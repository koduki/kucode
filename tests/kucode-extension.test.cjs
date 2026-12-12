'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const Module = require('node:module');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const TELEMETRY_ENV_KEYS = ['KUCODE_ADMIN_PORT', 'KUCODE_ADMIN_TOKEN', 'TRACEPARENT'];
function clearInheritedTelemetryEnv() {
  for (const key of TELEMETRY_ENV_KEYS) {
    delete process.env[key];
  }
}
clearInheritedTelemetryEnv();

test.beforeEach(() => {
  clearInheritedTelemetryEnv();
});

test.afterEach(() => {
  clearInheritedTelemetryEnv();
});

const extDir = path.resolve(__dirname, '../android/app/src/main/assets/kucode-tools');
const extensionPath = path.join(extDir, 'extension.js');
const acpClientPath = path.join(extDir, 'acp-client.js');
const acpWebviewPath = path.join(extDir, 'acp-webview.js');
const packageJsonPath = path.join(extDir, 'package.json');
const iconSvgPath = path.join(extDir, 'icon.svg');

function loadExtensionWithMockVscode(mockVscode, options = {}) {
  delete require.cache[extensionPath];
  delete require.cache[acpWebviewPath];
  delete require.cache[acpClientPath];
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    if (options.acpWebviewMock && request === './acp-webview') {
      return options.acpWebviewMock;
    }
    if (options.childProcessMock && (request === 'child_process' || request === 'node:child_process')) {
      return options.childProcessMock;
    }
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return require(extensionPath);
  } finally {
    Module._load = origLoad;
  }
}

function createMockVscode(options = {}) {
  const commands = new Map();
  const executedCommands = [];
  const configUpdates = [];
  const openedDocs = [];
  const openedDocOptions = [];
  const clipboardWrites = [];
  let clipboardWriteError = null;
  let clipboardReadAttempts = 0;
  const infoMessages = [];
  const errorMessages = [];
  const statusMessages = [];
  const treeProviders = new Map();
  const webviewViewProviders = new Map();
  const createdTerminals = [];
  const statusItems = [];
  let quickPickResolver = null;

  const vscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { Notification: 15 },
    ConfigurationTarget: { Global: 1 },
    TreeItemCollapsibleState: { None: 0 },
    EndOfLine: { LF: 1, CRLF: 2 },
    TreeItem: class TreeItem {
      constructor(label, collapsibleState) {
        this.label = label;
        this.collapsibleState = collapsibleState;
      }
    },
    ThemeIcon: class ThemeIcon {
      constructor(id) {
        this.id = id;
      }
    },
    ...(options.omitThemeColor
      ? {}
      : {
          ThemeColor: class ThemeColor {
            constructor(id) {
              this.id = id;
            }
          },
        }),
    commands: {
      registerCommand(id, handler) {
        commands.set(id, handler);
        return { dispose() {} };
      },
      async executeCommand(id) {
        executedCommands.push(id);
      },
    },
    window: {
      activeTextEditor: undefined,
      activeTerminal: undefined,
      registerTreeDataProvider(viewId, provider) {
        treeProviders.set(viewId, provider);
        return { dispose() {} };
      },
      registerWebviewViewProvider(viewId, provider, viewOptions) {
        webviewViewProviders.set(viewId, { provider, options: viewOptions });
        return { dispose() {} };
      },
      createTerminal(opts) {
        const sent = [];
        let shown = false;
        const term = {
          name: opts && opts.name,
          sent,
          get shown() {
            return shown;
          },
          show() {
            shown = true;
          },
          sendText(text, addNewLine) {
            sent.push({ text, addNewLine });
          },
          dispose() {},
        };
        createdTerminals.push(term);
        return term;
      },
      createStatusBarItem(alignment, priority) {
        const item = options.minimalStatusBarMock
          ? { alignment, priority, shown: false, show() { this.shown = true; }, dispose() {} }
          : {
              alignment,
              priority,
              shown: false,
              disposed: false,
              show() { this.shown = true; },
              hide() { this.shown = false; },
              dispose() { this.disposed = true; },
            };
        statusItems.push(item);
        return item;
      },
      ...(typeof options.createWebviewPanel === 'function'
        ? { createWebviewPanel: options.createWebviewPanel }
        : {}),
      setStatusBarMessage(msg, timeout) {
        statusMessages.push({ msg, timeout });
        return { dispose() {} };
      },
      async withProgress(_opts, task) {
        return await task();
      },
      async showTextDocument(doc, options) {
        openedDocs.push(doc);
        openedDocOptions.push(options || {});
      },
      async showQuickPick(items) {
        return quickPickResolver ? quickPickResolver(items) : undefined;
      },
      showInformationMessage(msg) {
        infoMessages.push(msg);
      },
      showErrorMessage(msg) {
        errorMessages.push(msg);
      },
    },
    workspace: {
      workspaceFolders: [],
      textDocuments: [],
      async openTextDocument(opts) {
        return opts;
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
    env: {
      clipboard: {
        async writeText(text) {
          if (clipboardWriteError) throw clipboardWriteError;
          clipboardWrites.push(text);
        },
        async readText() {
          clipboardReadAttempts += 1;
          throw new Error('Browser clipboard.readText must not be called in Android WebView');
        },
      },
    },
  };

  return {
    vscode,
    commands,
    executedCommands,
    configUpdates,
    openedDocs,
    openedDocOptions,
    clipboardWrites,
    get clipboardReadAttempts() {
      return clipboardReadAttempts;
    },
    setClipboardWriteError(err) {
      clipboardWriteError = err;
    },
    infoMessages,
    errorMessages,
    statusMessages,
    treeProviders,
    webviewViewProviders,
    createdTerminals,
    statusItems,
    setQuickPick(fn) {
      quickPickResolver = fn;
    },
  };
}

function createMockEditor({ lines, selections, eol = 1 }) {
  const edits = [];
  const editor = {
    selections,
    document: {
      eol,
      getText(sel) {
        return sel.text || '';
      },
      lineAt(lineNum) {
        return {
          text: lines[lineNum],
          rangeIncludingLineBreak: { kind: 'lineBreakRange', line: lineNum },
        };
      },
    },
    async edit(callback) {
      const builder = {
        delete(range) {
          edits.push({ op: 'delete', range });
        },
        replace(range, text) {
          edits.push({ op: 'replace', range, text });
        },
      };
      callback(builder);
      return true;
    },
  };
  return { editor, edits };
}

test('extension.js, acp-client.js, acp-webview.js pass node --check and manifest/icon are valid', () => {
  for (const scriptPath of [extensionPath, acpClientPath, acpWebviewPath]) {
    const syntax = spawnSync(process.execPath, ['--check', scriptPath], { encoding: 'utf8' });
    assert.equal(syntax.status, 0, `${path.basename(scriptPath)}: ${syntax.stderr}`);
  }

  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  assert.equal(pkg.name, 'kucode-tools');
  assert.equal(pkg.version, '0.13.1');
  assert.equal(pkg.main, './extension.js');
  assert.ok(Array.isArray(pkg.contributes.commands) && pkg.contributes.commands.length >= 26);

  const commandIds = new Set(pkg.contributes.commands.map((c) => c.command));
  assert.equal(commandIds.has('kucode.runDiagnostics'), false);
  assert.equal(commandIds.has('kucode.openLogs'), false);
  for (const required of [
    'kucode.openAcpChat',
    'kucode.toggleAcpChat',
    'kucode.openAgentMissionControl',
    'kucode.jumpToWaitingAcpSession',
    'kucode.prevAcpSession',
    'kucode.nextAcpSession',
    'kucode.sendSelectionToAcp',
    'kucode.askAcpFixDiagnostics',
    'kucode.setupAntigravityCli',
    'kucode.setupCopilotCli',
    'kucode.editorCopy',
    'kucode.editorCut',
    'kucode.editorPaste',
    'kucode.terminalCopy',
    'kucode.terminalPaste',
    'kucode.runDoctor',
    'kucode.openSessionLogs',
    'kucode.exportToDownloads',
    'kucode.shareViaAndroid',
    'kucode.openBatterySettings',
  ]) {
    assert.ok(commandIds.has(required), `Missing command ${required} in package.json`);
  }

  const views = pkg.contributes.views.kucode || [];
  assert.ok(views.some((v) => v.id === 'kucode.acpChatView' && v.type === 'webview'));
  const defaultAgentProp = pkg.contributes.configuration.properties['kucode.acp.defaultAgent'];
  assert.ok(defaultAgentProp);
  assert.equal(defaultAgentProp.default, 'antigravity');
  assert.equal(defaultAgentProp.enum[0], 'antigravity');
  assert.equal(defaultAgentProp.scope, 'application');
  assert.equal(defaultAgentProp.restricted, true);
  const permModeProp = pkg.contributes.configuration.properties['kucode.acp.permissionMode'];
  assert.ok(permModeProp);
  assert.deepEqual(permModeProp.enum, ['ask', 'auto', 'allowAll']);
  assert.match(permModeProp.description, /Bypass/);
  assert.equal(permModeProp.scope, 'application');
  assert.equal(permModeProp.restricted, true);
  const agentsProp = pkg.contributes.configuration.properties['kucode.acp.agents'];
  assert.ok(agentsProp);
  assert.equal(agentsProp.scope, 'application');
  assert.equal(agentsProp.restricted, true);
  const maxSessProp = pkg.contributes.configuration.properties['kucode.acp.maxConcurrentSessions'];
  assert.ok(maxSessProp);
  assert.equal(maxSessProp.scope, 'application');
  assert.equal(maxSessProp.restricted, true);
  assert.equal(maxSessProp.default, 4);
  assert.equal(maxSessProp.minimum, 1);
  assert.equal(maxSessProp.maximum, 8);
  const idleTimeoutProp = pkg.contributes.configuration.properties['kucode.acp.promptIdleTimeoutMs'];
  assert.ok(idleTimeoutProp);
  assert.equal(idleTimeoutProp.type, 'number');
  assert.equal(idleTimeoutProp.scope, 'application');
  assert.equal(idleTimeoutProp.restricted, true);
  assert.equal(idleTimeoutProp.default, 300000);
  assert.equal(idleTimeoutProp.minimum, 10000);
  assert.equal(idleTimeoutProp.maximum, 1800000);

  const keybindings = pkg.contributes.keybindings || [];
  assert.ok(keybindings.some((k) => k.command === 'kucode.toggleAcpChat' && k.key === 'ctrl+alt+i'));
  assert.ok(keybindings.some((k) => k.command === 'kucode.jumpToWaitingAcpSession' && k.key === 'alt+j'));
  assert.ok(keybindings.some((k) => k.command === 'kucode.openAgentMissionControl' && k.key === 'ctrl+shift+a'));
  assert.ok(keybindings.some((k) => k.command === 'kucode.prevAcpSession' && k.key === 'ctrl+alt+['));
  assert.ok(keybindings.some((k) => k.command === 'kucode.nextAcpSession' && k.key === 'ctrl+alt+]'));
  assert.ok(keybindings.some((k) => k.command === 'kucode.sendSelectionToAcp' && k.key === 'ctrl+shift+i' && k.when === 'editorTextFocus'));
  assert.ok(keybindings.some((k) => k.command === 'kucode.editorCopy' && k.key === 'ctrl+c' && k.when === 'editorTextFocus'));
  assert.ok(keybindings.some((k) => k.command === 'kucode.editorCut' && k.key === 'ctrl+x' && k.when === 'editorTextFocus && !editorReadonly'));
  assert.ok(keybindings.some((k) => k.command === 'kucode.editorPaste' && k.key === 'ctrl+v' && k.when === 'editorTextFocus && !editorReadonly'));
  assert.ok(keybindings.some((k) => k.command === 'kucode.terminalPaste' && k.key === 'ctrl+shift+v' && k.when === 'terminalFocus'));
  assert.ok(keybindings.some((k) => k.command === 'kucode.terminalPaste' && k.key === 'ctrl+v' && k.when === 'terminalFocus'));
  // Ctrl+C must stay untouched in terminalFocus so SIGINT continues to work
  assert.ok(!keybindings.some((k) => k.key === 'ctrl+c' && String(k.when).includes('terminalFocus')));

  const editorTitle = pkg.contributes.menus['editor/title'].map((m) => m.command);
  assert.ok(editorTitle.includes('kucode.openAgentMissionControl'));
  assert.ok(editorTitle.includes('kucode.toggleAcpChat'));

  const editorCtx = pkg.contributes.menus['editor/context'].map((m) => m.command);
  assert.ok(editorCtx.includes('kucode.editorCut'));
  assert.ok(editorCtx.includes('kucode.editorCopy'));
  assert.ok(editorCtx.includes('kucode.editorPaste'));
  assert.ok(editorCtx.includes('kucode.sendSelectionToAcp'));
  assert.ok(editorCtx.includes('kucode.runDoctor'));
  assert.ok(editorCtx.includes('kucode.openSessionLogs'));
  assert.ok(!editorCtx.includes('kucode.runDiagnostics'));
  assert.ok(!editorCtx.includes('kucode.openLogs'));

  const explorerCtxEntries = pkg.contributes.menus['explorer/context'];
  const explorerCtx = explorerCtxEntries.map((m) => m.command);
  assert.ok(explorerCtx.includes('kucode.exportToDownloads'));
  assert.ok(explorerCtx.includes('kucode.shareViaAndroid'));
  assert.ok(explorerCtx.includes('kucode.runDoctor'));
  assert.ok(explorerCtx.includes('kucode.openSessionLogs'));
  assert.ok(explorerCtx.includes('kucode.openManager'));
  assert.ok(!explorerCtx.includes('kucode.runDiagnostics'));
  assert.ok(!explorerCtx.includes('kucode.openLogs'));
  assert.deepEqual(
    explorerCtxEntries.find((m) => m.command === 'kucode.exportToDownloads'),
    {
      command: 'kucode.exportToDownloads',
      when: '!explorerResourceIsFolder && resourceScheme == file',
      group: '7_kucode_transfer@1',
    }
  );
  assert.deepEqual(
    explorerCtxEntries.find((m) => m.command === 'kucode.shareViaAndroid'),
    {
      command: 'kucode.shareViaAndroid',
      when: '!explorerResourceIsFolder && resourceScheme == file',
      group: '7_kucode_transfer@2',
    }
  );

  const terminalCtx = pkg.contributes.menus['terminal/context'].map((m) => m.command);
  assert.ok(terminalCtx.includes('kucode.terminalCopy'));
  assert.ok(terminalCtx.includes('kucode.terminalPaste'));

  const svg = fs.readFileSync(iconSvgPath, 'utf8');
  assert.match(svg, /<svg\b/);
});

test('activate registers all manifest commands, ACP webview provider, sidebar tree provider, and status bar items', () => {
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
  const mock = createMockVscode();
  const ext = loadExtensionWithMockVscode(mock.vscode);
  const context = { subscriptions: [] };

  ext.activate(context);

  assert.equal(ext.EXTENSION_VERSION, '0.13.1');
  assert.equal(mock.commands.has('kucode.runDiagnostics'), false);
  assert.equal(mock.commands.has('kucode.openLogs'), false);
  for (const cmd of pkg.contributes.commands) {
    assert.ok(mock.commands.has(cmd.command), `Missing command handler for ${cmd.command}`);
  }
  assert.ok(mock.webviewViewProviders.has('kucode.acpChatView'));
  assert.equal(mock.webviewViewProviders.get('kucode.acpChatView').options.webviewOptions.retainContextWhenHidden, true);

  assert.ok(mock.treeProviders.has('kucode.menuView'));
  const provider = mock.treeProviders.get('kucode.menuView');
  const entries = provider.getChildren();
  assert.ok(entries.length >= 17);
  const sidebarCommands = new Set(entries.map((e) => e.command));
  assert.equal(sidebarCommands.has('kucode.runDiagnostics'), false);
  assert.equal(sidebarCommands.has('kucode.openLogs'), false);
  for (const required of [
    'kucode.openAcpChat',
    'kucode.openAgentMissionControl',
    'kucode.setupAntigravityCli',
    'kucode.setupCopilotCli',
    'kucode.editorCopy',
    'kucode.editorCut',
    'kucode.editorPaste',
    'kucode.terminalCopy',
    'kucode.terminalPaste',
    'kucode.runDoctor',
    'kucode.openSessionLogs',
    'kucode.openBatterySettings',
  ]) {
    assert.ok(sidebarCommands.has(required), `Sidebar missing ${required}`);
  }
  for (const entry of entries) {
    const item = provider.getTreeItem(entry);
    assert.ok(mock.commands.has(item.command.command), `Sidebar entry references unknown command ${item.command.command}`);
  }
  assert.equal(mock.statusItems.length, 2);
  assert.equal(mock.statusItems[0].shown, true);
  assert.equal(mock.statusItems[0].command, 'kucode.openMenu');
  assert.equal(mock.statusItems[1].shown, true);
  assert.equal(mock.statusItems[1].alignment, mock.vscode.StatusBarAlignment.Left);
  assert.equal(mock.statusItems[1].priority, 99);
  assert.equal(mock.statusItems[1].command, 'kucode.openAgentMissionControl');
  assert.equal(mock.statusItems[1].text, '$(hubot) ACP');
});

test('commands invoke kucode doctor, authenticated host endpoints, and apply spatial scale & optical theme presets', async (t) => {
  const received = [];
  const expectedToken = 'test-admin-token-42';
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.headers['x-kucode-token'] !== expectedToken) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      received.push({ method: req.method, url: req.url, body });
      if (req.method === 'GET' && req.url === '/host-status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: 'READY', batteryOptIgnored: true }));
      } else {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const prevPort = process.env.KUCODE_ADMIN_PORT;
  const prevToken = process.env.KUCODE_ADMIN_TOKEN;
  process.env.KUCODE_ADMIN_PORT = String(server.address().port);
  process.env.KUCODE_ADMIN_TOKEN = expectedToken;
  t.after(() => {
    if (prevPort === undefined) delete process.env.KUCODE_ADMIN_PORT;
    else process.env.KUCODE_ADMIN_PORT = prevPort;
    if (prevToken === undefined) delete process.env.KUCODE_ADMIN_TOKEN;
    else process.env.KUCODE_ADMIN_TOKEN = prevToken;
  });

  const realCp = require('node:child_process');
  const execCalls = [];
  let doctorMode = 'ok';
  const doctorReport = '# KuCode Environment & Runtime Doctor\n- [PASS] runtime-binaries\n';
  const mockExecFile = (bin, args, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    const options = typeof opts === 'function' ? {} : (opts || {});
    execCalls.push({ bin, args, options });
    if (doctorMode === 'fail') {
      callback(new Error('spawn ENOENT ' + expectedToken), '', 'stderr ' + expectedToken);
      return;
    }
    callback(null, doctorReport, '');
  };

  const mock = createMockVscode();
  const ext = loadExtensionWithMockVscode(mock.vscode, {
    childProcessMock: { ...realCp, execFile: mockExecFile },
  });
  ext.activate({ subscriptions: [] });

  await mock.commands.get('kucode.runDoctor')();
  assert.equal(execCalls.length, 1);
  assert.equal(execCalls[0].bin, '/usr/local/bin/kucode');
  assert.deepEqual(execCalls[0].args, ['doctor', '--markdown']);
  assert.equal(execCalls[0].options.timeout, 30000);
  assert.equal(execCalls[0].options.maxBuffer, 512 * 1024);
  assert.deepEqual(mock.openedDocs[0], { content: doctorReport, language: 'markdown' });
  assert.equal(mock.openedDocOptions[0].preview, true);
  assert.equal(mock.clipboardWrites[0], doctorReport);
  assert.ok(received.some((r) => r.method === 'POST' && r.url === '/copy' && r.body === doctorReport));

  // Doctor failure path reports error cleanly without leaking KUCODE_ADMIN_TOKEN
  doctorMode = 'fail';
  await mock.commands.get('kucode.runDoctor')();
  assert.equal(mock.errorMessages.length, 1);
  assert.equal(mock.errorMessages[0].includes(expectedToken), false);

  await mock.commands.get('kucode.setupAntigravityCli')();
  assert.equal(mock.createdTerminals.length, 1);
  assert.equal(mock.createdTerminals[0].sent[0].text, 'kucode-install-agy && agy acp --login');
  assert.equal(mock.createdTerminals[0].sent[0].addNewLine, true);

  await mock.commands.get('kucode.setupCopilotCli')();
  assert.equal(mock.createdTerminals.length, 2);
  assert.equal(mock.createdTerminals[1].sent[0].text, 'kucode-install-copilot && copilot login');
  assert.equal(mock.createdTerminals[1].sent[0].addNewLine, true);

  await mock.commands.get('kucode.openManager')();
  await mock.commands.get('kucode.requestStorage')();
  assert.ok(received.some((r) => r.method === 'POST' && r.url === '/open-boot'));
  assert.ok(received.some((r) => r.method === 'POST' && r.url === '/storage-permission'));

  mock.setQuickPick((items) => items[2]); // 特大
  await mock.commands.get('kucode.selectDisplayScale')();
  assert.ok(mock.configUpdates.some((u) => u.key === 'window.zoomLevel' && u.value === 1.0));
  assert.ok(mock.configUpdates.some((u) => u.key === 'editor.fontSize' && u.value === 18));

  mock.setQuickPick((items) => items[1]); // VST
  await mock.commands.get('kucode.selectOpticalTheme')();
  assert.ok(mock.configUpdates.some((u) => u.key === 'workbench.colorCustomizations' && u.value['editor.background'] === '#12141a'));

  // Missing port / wrong token fails cleanly against /host-status
  process.env.KUCODE_ADMIN_TOKEN = 'bad-token';
  await assert.rejects(ext.callHost('GET', '/host-status'), /HTTP 403/);
  delete process.env.KUCODE_ADMIN_PORT;
  await assert.rejects(ext.callHost('GET', '/host-status'), /KUCODE_ADMIN_PORT is not configured/);
});

test('editor and terminal copy/cut/paste bridge uses Android host clipboard safely', async (t) => {
  let hostClipboard = '';
  let failHostCopy = false;
  let failHostRead = false;
  const expectedToken = 'clipboard-test-token';

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-kucode-token'] !== expectedToken) {
        res.writeHead(403, { 'Content-Type': 'text/plain' });
        res.end('Forbidden');
        return;
      }
      if (req.method === 'POST' && req.url === '/copy') {
        if (failHostCopy) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('clipboard unavailable');
          return;
        }
        hostClipboard = Buffer.concat(chunks).toString('utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
        return;
      }
      if (req.method === 'GET' && req.url === '/clipboard') {
        if (failHostRead) {
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('clipboard unavailable');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(hostClipboard);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const prevPort = process.env.KUCODE_ADMIN_PORT;
  const prevToken = process.env.KUCODE_ADMIN_TOKEN;
  process.env.KUCODE_ADMIN_PORT = String(server.address().port);
  process.env.KUCODE_ADMIN_TOKEN = expectedToken;
  t.after(() => {
    if (prevPort === undefined) delete process.env.KUCODE_ADMIN_PORT;
    else process.env.KUCODE_ADMIN_PORT = prevPort;
    if (prevToken === undefined) delete process.env.KUCODE_ADMIN_TOKEN;
    else process.env.KUCODE_ADMIN_TOKEN = prevToken;
  });

  const mock = createMockVscode();
  const ext = loadExtensionWithMockVscode(mock.vscode);
  ext.activate({ subscriptions: [] });

  // 1. Editor copy with single selection
  const selA = { isEmpty: false, active: { line: 0 }, text: 'こんにちは KuCode' };
  let ed = createMockEditor({ lines: ['こんにちは KuCode'], selections: [selA] });
  mock.vscode.window.activeTextEditor = ed.editor;
  await mock.commands.get('kucode.editorCopy')();
  assert.equal(hostClipboard, 'こんにちは KuCode');
  assert.equal(mock.statusMessages.at(-1).msg, '$(check) コピーしました');

  // 2. Editor copy with empty selections on same line deduplicates and respects CRLF
  ed = createMockEditor({
    lines: ['line zero', 'line one'],
    selections: [
      { isEmpty: true, active: { line: 1 } },
      { isEmpty: true, active: { line: 1 } },
    ],
    eol: mock.vscode.EndOfLine.CRLF,
  });
  mock.vscode.window.activeTextEditor = ed.editor;
  await mock.commands.get('kucode.editorCopy')();
  assert.equal(hostClipboard, 'line one\r\n');

  // 3. Editor cut copies first and deletes non-empty selections
  const selCut1 = { isEmpty: false, active: { line: 0 }, text: 'alpha' };
  const selCut2 = { isEmpty: false, active: { line: 1 }, text: 'beta' };
  ed = createMockEditor({ lines: ['alpha', 'beta'], selections: [selCut1, selCut2] });
  mock.vscode.window.activeTextEditor = ed.editor;
  await mock.commands.get('kucode.editorCut')();
  assert.equal(hostClipboard, 'alpha\nbeta');
  assert.deepEqual(ed.edits, [
    { op: 'delete', range: selCut1 },
    { op: 'delete', range: selCut2 },
  ]);

  // 4. Editor cut must NOT delete document content when clipboard write fails completely
  failHostCopy = true;
  mock.setClipboardWriteError(new Error('web clipboard denied'));
  ed = createMockEditor({ lines: ['precious'], selections: [{ isEmpty: false, active: { line: 0 }, text: 'precious' }] });
  mock.vscode.window.activeTextEditor = ed.editor;
  await mock.commands.get('kucode.editorCut')();
  assert.equal(ed.edits.length, 0);
  assert.match(mock.errorMessages.at(-1), /切り取りに失敗しました/);
  failHostCopy = false;
  mock.setClipboardWriteError(null);

  // 5. Editor paste reads host clipboard (never browser readText) and distributes lines across multi-cursors
  hostClipboard = 'first\r\nsecond';
  const cur1 = { isEmpty: true, active: { line: 0 } };
  const cur2 = { isEmpty: true, active: { line: 1 } };
  ed = createMockEditor({ lines: ['', ''], selections: [cur1, cur2] });
  mock.vscode.window.activeTextEditor = ed.editor;
  await mock.commands.get('kucode.editorPaste')();
  assert.deepEqual(ed.edits, [
    { op: 'replace', range: cur1, text: 'first' },
    { op: 'replace', range: cur2, text: 'second' },
  ]);
  assert.equal(mock.clipboardReadAttempts, 0);

  // 6. Editor paste with empty clipboard shows feedback without editing
  hostClipboard = '';
  ed = createMockEditor({ lines: ['keep'], selections: [cur1] });
  mock.vscode.window.activeTextEditor = ed.editor;
  await mock.commands.get('kucode.editorPaste')();
  assert.equal(ed.edits.length, 0);
  assert.equal(mock.statusMessages.at(-1).msg, 'クリップボードは空です');

  // 7. Terminal copy delegates to VS Code selection copy command
  const terminalSent = [];
  let terminalShown = 0;
  const mockTerminal = {
    sendText(text, addNewLine) {
      terminalSent.push({ text, addNewLine });
    },
    show(preserveFocus) {
      assert.equal(preserveFocus, false);
      terminalShown += 1;
    },
  };
  mock.vscode.window.activeTerminal = mockTerminal;
  await mock.commands.get('kucode.terminalCopy')();
  assert.equal(mock.executedCommands.at(-1), 'workbench.action.terminal.copySelection');

  // 8. Terminal paste normalizes CRLF/CR to LF and never auto-appends newline
  hostClipboard = 'echo 1\r\necho 日本語\rpwd';
  await mock.commands.get('kucode.terminalPaste')();
  assert.deepEqual(terminalSent.at(-1), { text: 'echo 1\necho 日本語\npwd', addNewLine: false });
  assert.equal(terminalShown, 1);
  assert.equal(mock.clipboardReadAttempts, 0);

  // 9. editorPaste falls back to active terminal when no text editor is focused
  mock.vscode.window.activeTextEditor = undefined;
  hostClipboard = 'gh auth status';
  await mock.commands.get('kucode.editorPaste')();
  assert.deepEqual(terminalSent.at(-1), { text: 'gh auth status', addNewLine: false });

  // 10. Host clipboard 503 reports an error cleanly without touching terminal
  failHostRead = true;
  const sentBeforeErr = terminalSent.length;
  await mock.commands.get('kucode.terminalPaste')();
  assert.equal(terminalSent.length, sentBeforeErr);
  assert.match(mock.errorMessages.at(-1), /ターミナルへの貼り付けに失敗しました/);

  // 11. No active terminal notifies cleanly
  failHostRead = false;
  mock.vscode.window.activeTerminal = undefined;
  await mock.commands.get('kucode.terminalCopy')();
  assert.equal(mock.infoMessages.at(-1), 'アクティブなターミナルがありません');
});

test('openSessionLogs lists current and past abnormal sessions and opens AI bundle', async (t) => {
  const expectedToken = 'session-test-token';
  const postedEvents = [];
  let copiedBundle = '';

  const sessionsPayload = {
    schemaVersion: 'kucode-session-v1',
    currentSessionId: '20261124-010000-aa11bb',
    previousAbnormalSessionId: '20261124-003000-cc22dd',
    sessions: [
      {
        sessionId: '20261124-010000-aa11bb',
        status: 'RUNNING',
        exitCategory: 'RUNNING',
        exitSummary: 'active',
        startedAtUtc: '2026-11-24T01:00:00Z',
        durationHuman: '2m 10s',
        errorCount: 0,
        warnCount: 1,
        isCurrentSession: true,
      },
      {
        sessionId: '20261124-003000-cc22dd',
        status: 'ENDED_ABNORMALLY',
        exitCategory: 'LOW_MEMORY',
        exitSummary: 'Killed by Android LMKD',
        startedAtUtc: '2026-11-24T00:30:00Z',
        durationHuman: '18m 5s',
        errorCount: 2,
        warnCount: 3,
        isCurrentSession: false,
      },
    ],
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.headers['x-kucode-token'] !== expectedToken) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (req.method === 'GET' && req.url === '/sessions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(sessionsPayload));
      } else if (req.method === 'GET' && req.url === '/sessions/20261124-003000-cc22dd?format=ai') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('# AI Bundle for 20261124-003000-cc22dd\nREASON_LOW_MEMORY');
      } else if (req.method === 'POST' && req.url === '/copy') {
        copiedBundle = body;
        res.writeHead(200);
        res.end('ok');
      } else if (req.method === 'POST' && req.url === '/event') {
        postedEvents.push(JSON.parse(body));
        res.writeHead(200);
        res.end('ok');
      } else {
        res.writeHead(404);
        res.end('Not Found');
      }
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const prevPort = process.env.KUCODE_ADMIN_PORT;
  const prevToken = process.env.KUCODE_ADMIN_TOKEN;
  process.env.KUCODE_ADMIN_PORT = String(server.address().port);
  process.env.KUCODE_ADMIN_TOKEN = expectedToken;
  t.after(() => {
    if (prevPort === undefined) delete process.env.KUCODE_ADMIN_PORT;
    else process.env.KUCODE_ADMIN_PORT = prevPort;
    if (prevToken === undefined) delete process.env.KUCODE_ADMIN_TOKEN;
    else process.env.KUCODE_ADMIN_TOKEN = prevToken;
  });

  const mock = createMockVscode();
  let closeTerminalHandler = null;
  mock.vscode.window.onDidCloseTerminal = (fn) => {
    closeTerminalHandler = fn;
    return { dispose() {} };
  };

  const ext = loadExtensionWithMockVscode(mock.vscode);
  ext.activate({ subscriptions: [] });

  let presentedItems = [];
  mock.setQuickPick((items) => {
    presentedItems = items;
    return items[0]; // Top item should be the previous abnormal session shortcut
  });

  await mock.commands.get('kucode.openSessionLogs')();
  assert.ok(presentedItems.length >= 3);
  assert.match(presentedItems[0].label, /前回異常終了/);
  assert.equal(mock.openedDocs.at(-1).language, 'markdown');
  assert.match(mock.openedDocs.at(-1).content, /REASON_LOW_MEMORY/);
  assert.match(copiedBundle, /REASON_LOW_MEMORY/);

  assert.equal(typeof closeTerminalHandler, 'function');
  closeTerminalHandler({ name: 'bash', exitStatus: { code: 137, reason: 1 } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(postedEvents.some((e) => e.source === 'ext.terminal' && e.level === 'WARN' && e.msg.includes('code=137')));
});

test('createSnapshotContentProvider stores, serves, and clears snapshots and registers scheme on activate', () => {
  const mock = createMockVscode();
  const registeredContentProviders = new Map();
  mock.vscode.workspace.registerTextDocumentContentProvider = (scheme, provider) => {
    registeredContentProviders.set(scheme, provider);
    return { dispose() {} };
  };

  const ext = loadExtensionWithMockVscode(mock.vscode);
  const directProvider = ext.createSnapshotContentProvider();
  const uriA = {
    scheme: 'kucode-acp-snapshot',
    path: '/workspace/app.js',
    toString() {
      return 'kucode-acp-snapshot:/workspace/app.js?turn=1';
    },
  };
  assert.equal(directProvider.provideTextDocumentContent(uriA), '');
  directProvider.setSnapshot(uriA.toString(), 'const x = 1;\n');
  assert.equal(directProvider.provideTextDocumentContent(uriA), 'const x = 1;\n');
  assert.equal(directProvider.provideTextDocumentContent('kucode-acp-snapshot:/workspace/app.js?turn=1'), 'const x = 1;\n');
  directProvider.clearSnapshots();
  assert.equal(directProvider.provideTextDocumentContent(uriA), '');

  const context = { subscriptions: [] };
  ext.activate(context);
  assert.ok(registeredContentProviders.has('kucode-acp-snapshot'));
  const registered = registeredContentProviders.get('kucode-acp-snapshot');
  registered.setSnapshot('kucode-acp-snapshot:/workspace/a.txt', 'before');
  assert.equal(registered.provideTextDocumentContent('kucode-acp-snapshot:/workspace/a.txt'), 'before');

  const webviewProvider = mock.webviewViewProviders.get('kucode.acpChatView').provider;
  assert.equal(webviewProvider.extensionVersion, '0.13.1');

  ext.deactivate();
  assert.equal(registered.provideTextDocumentContent('kucode-acp-snapshot:/workspace/a.txt'), '');
});

test('ensureDockedInSecondarySideBar docks once idempotently, deduplicates concurrent calls, and guards minimal mocks', async () => {
  const mock = createMockVscode();
  const ext = loadExtensionWithMockVscode(mock.vscode);

  // Minimal mock context without globalState must NOT schedule startup docking or dock
  ext.activate({ subscriptions: [] });
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(mock.executedCommands.length, 0);
  assert.equal(await ext.ensureDockedInSecondarySideBar({ subscriptions: [] }), false);

  // Legacy openAcpChat behavior preserved when no globalState exists
  await mock.commands.get('kucode.openAcpChat')();
  assert.deepEqual(mock.executedCommands, ['workbench.view.extension.kucode', 'kucode.acpChatView.focus']);
  ext.deactivate();

  // Context with globalState docks once and deduplicates concurrent calls
  mock.executedCommands.length = 0;
  const store = new Map();
  let updateCalls = 0;
  const globalState = {
    get(key) {
      return store.get(key);
    },
    async update(key, value) {
      updateCalls += 1;
      store.set(key, value);
    },
  };
  const ctx = { subscriptions: [], globalState };

  const [r1, r2] = await Promise.all([
    ext.ensureDockedInSecondarySideBar(ctx),
    ext.ensureDockedInSecondarySideBar(ctx),
  ]);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(updateCalls, 1);
  assert.equal(store.get('kucode.acpChatView.dockedInSecondarySideBar'), true);
  assert.deepEqual(mock.executedCommands, [
    'kucode.acpChatView.focus',
    'workbench.action.moveViewToSecondarySideBar',
    'workbench.view.explorer',
    'kucode.acpChatView.focus',
  ]);

  // Subsequent call is a no-op once persisted
  mock.executedCommands.length = 0;
  assert.equal(await ext.ensureDockedInSecondarySideBar(ctx), true);
  assert.equal(mock.executedCommands.length, 0);

  // If focus fails, do not invoke moveViewToSecondarySideBar and do not persist
  const failingMock = createMockVscode();
  failingMock.vscode.commands.executeCommand = async (id) => {
    failingMock.executedCommands.push(id);
    if (id === 'kucode.acpChatView.focus') {
      throw new Error('focus unavailable');
    }
  };
  const ext2 = loadExtensionWithMockVscode(failingMock.vscode);
  const store2 = new Map();
  const ctx2 = {
    subscriptions: [],
    globalState: {
      get: (k) => store2.get(k),
      update: async (k, v) => store2.set(k, v),
    },
  };
  assert.equal(await ext2.ensureDockedInSecondarySideBar(ctx2), false);
  assert.deepEqual(failingMock.executedCommands, ['kucode.acpChatView.focus']);
  assert.equal(store2.get('kucode.acpChatView.dockedInSecondarySideBar'), undefined);

  // Startup docking timer is canceled cleanly on deactivate()
  const mock3 = createMockVscode();
  const ext3 = loadExtensionWithMockVscode(mock3.vscode);
  const store3 = new Map();
  ext3.activate({
    subscriptions: [],
    globalState: {
      get: (k) => store3.get(k),
      update: async (k, v) => store3.set(k, v),
    },
  });
  ext3.deactivate();
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(mock3.executedCommands.length, 0);
});

test('kucode.toggleAcpChat toggles auxiliary bar when visible and opens chat without switching left sidebar when docked', async () => {
  const mock = createMockVscode();
  const ext = loadExtensionWithMockVscode(mock.vscode);
  const store = new Map([['kucode.acpChatView.dockedInSecondarySideBar', true]]);
  const ctx = {
    subscriptions: [],
    globalState: {
      get: (k) => store.get(k),
      update: async (k, v) => store.set(k, v),
    },
  };

  ext.activate(ctx);
  const provider = mock.webviewViewProviders.get('kucode.acpChatView').provider;

  let visible = true;
  provider.isViewVisible = () => visible;

  await mock.commands.get('kucode.toggleAcpChat')();
  assert.deepEqual(mock.executedCommands, ['workbench.action.toggleAuxiliaryBar']);

  mock.executedCommands.length = 0;
  visible = false;
  await mock.commands.get('kucode.toggleAcpChat')();
  assert.deepEqual(mock.executedCommands, ['kucode.acpChatView.focus']);
  assert.ok(!mock.executedCommands.includes('workbench.view.extension.kucode'));

  ext.deactivate();
});

test('kucode.askAcpFixDiagnostics forwards explicit args and falls back to active editor diagnostics', async () => {
  const mock = createMockVscode();
  const fallbackDiags = [{ message: 'Type mismatch', severity: 0 }];
  mock.vscode.languages = {
    getDiagnostics(uri) {
      return uri && uri.fsPath === '/workspace/main.ts' ? fallbackDiags : [];
    },
  };

  const ext = loadExtensionWithMockVscode(mock.vscode);
  ext.activate({ subscriptions: [] });
  const provider = mock.webviewViewProviders.get('kucode.acpChatView').provider;

  const calls = [];
  provider.attachDiagnosticsPrompt = async (uri, range, diagnostics) => {
    calls.push({ uri, range, diagnostics });
  };

  // Explicit invocation (e.g., from QuickFix CodeAction)
  const explicitUri = { fsPath: '/workspace/foo.ts' };
  const explicitRange = { start: { line: 3 }, end: { line: 3 }, isEmpty: true };
  const explicitDiags = [{ message: 'Cannot find name x' }];
  await mock.commands.get('kucode.askAcpFixDiagnostics')(explicitUri, explicitRange, explicitDiags);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].uri, explicitUri);
  assert.equal(calls[0].range, explicitRange);
  assert.deepEqual(calls[0].diagnostics, explicitDiags);

  // Fallback invocation without args uses activeTextEditor + languages.getDiagnostics
  const editorUri = { fsPath: '/workspace/main.ts' };
  const editorSel = { start: { line: 10 }, end: { line: 12 }, isEmpty: false };
  mock.vscode.window.activeTextEditor = {
    document: { uri: editorUri },
    selection: editorSel,
  };
  await mock.commands.get('kucode.askAcpFixDiagnostics')();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].uri, editorUri);
  assert.equal(calls[1].range, editorSel);
  assert.deepEqual(calls[1].diagnostics, fallbackDiags);

  ext.deactivate();
});

test('CodeActionProvider registers and returns QuickFix & selection actions, and editor events push implicit context', () => {
  const mock = createMockVscode();
  const registeredCodeActionProviders = [];
  let activeEditorListener = null;
  let selectionListener = null;

  mock.vscode.CodeActionKind = { QuickFix: 'quickfix', Refactor: 'refactor' };
  mock.vscode.CodeAction = class CodeAction {
    constructor(title, kind) {
      this.title = title;
      this.kind = kind;
    }
  };
  mock.vscode.languages = {
    registerCodeActionsProvider(selector, provider, metadata) {
      registeredCodeActionProviders.push({ selector, provider, metadata });
      return { dispose() {} };
    },
  };
  mock.vscode.window.onDidChangeActiveTextEditor = (fn) => {
    activeEditorListener = fn;
    return { dispose() {} };
  };
  mock.vscode.window.onDidChangeTextEditorSelection = (fn) => {
    selectionListener = fn;
    return { dispose() {} };
  };

  const ext = loadExtensionWithMockVscode(mock.vscode);
  ext.activate({ subscriptions: [] });

  assert.equal(registeredCodeActionProviders.length, 1);
  assert.deepEqual(registeredCodeActionProviders[0].selector, { scheme: 'file' });
  const codeActionProvider = registeredCodeActionProviders[0].provider;

  const doc = { uri: { fsPath: '/workspace/app.js' } };
  const emptyRange = { isEmpty: true };
  const nonEmptyRange = { isEmpty: false, start: { line: 1 }, end: { line: 4 } };
  const diags = [{ message: 'Unexpected token' }];

  // No diagnostics, empty selection -> no actions
  assert.deepEqual(codeActionProvider.provideCodeActions(doc, emptyRange, { diagnostics: [] }), []);

  // Diagnostics + non-empty selection -> QuickFix + Refactor actions
  const actions = codeActionProvider.provideCodeActions(doc, nonEmptyRange, { diagnostics: diags });
  assert.equal(actions.length, 2);
  assert.equal(actions[0].title, 'KuCode AI: エラーを修正相談');
  assert.equal(actions[0].kind, 'quickfix');
  assert.equal(actions[0].command.command, 'kucode.askAcpFixDiagnostics');
  assert.deepEqual(actions[0].command.arguments, [doc.uri, nonEmptyRange, diags]);

  assert.equal(actions[1].title, 'KuCode AI: 選択範囲を説明 / 相談');
  assert.equal(actions[1].kind, 'refactor');
  assert.equal(actions[1].command.command, 'kucode.sendSelectionToAcp');

  // Editor & selection events trigger pushImplicitContext
  const provider = mock.webviewViewProviders.get('kucode.acpChatView').provider;
  let pushCount = 0;
  provider.pushImplicitContext = () => {
    pushCount += 1;
  };
  assert.equal(typeof activeEditorListener, 'function');
  assert.equal(typeof selectionListener, 'function');
  activeEditorListener({});
  selectionListener({});
  assert.equal(pushCount, 2);

  ext.deactivate();
});

test('kucode.openBatterySettings invokes POST /battery-settings and reports host errors cleanly', async (t) => {
  const expectedToken = 'battery-cmd-token';
  let postCount = 0;
  let forceError = false;

  const server = http.createServer((req, res) => {
    if (req.headers['x-kucode-token'] !== expectedToken) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }
    if (req.method === 'POST' && req.url === '/battery-settings') {
      if (forceError) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('failed');
        return;
      }
      postCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const prevPort = process.env.KUCODE_ADMIN_PORT;
  const prevToken = process.env.KUCODE_ADMIN_TOKEN;
  process.env.KUCODE_ADMIN_PORT = String(server.address().port);
  process.env.KUCODE_ADMIN_TOKEN = expectedToken;
  t.after(() => {
    if (prevPort === undefined) delete process.env.KUCODE_ADMIN_PORT;
    else process.env.KUCODE_ADMIN_PORT = prevPort;
    if (prevToken === undefined) delete process.env.KUCODE_ADMIN_TOKEN;
    else process.env.KUCODE_ADMIN_TOKEN = prevToken;
  });

  const mock = createMockVscode();
  const ext = loadExtensionWithMockVscode(mock.vscode);
  ext.activate({ subscriptions: [] });
  t.after(() => ext.deactivate());

  await mock.commands.get('kucode.openBatterySettings')();
  assert.equal(postCount, 1);

  forceError = true;
  await mock.commands.get('kucode.openBatterySettings')();
  assert.match(mock.errorMessages.at(-1), /バッテリー最適化設定を開けませんでした/);
});

test('maybePromptBatteryOptimization prompts once per version until dismissed and cancels on deactivate', async (t) => {
  const expectedToken = 'battery-prompt-token';
  let statusPayload = { state: 'READY', batteryOptIgnored: true, notificationsEnabled: true, hasAllFilesAccess: true };
  let delayMs = 0;
  let batteryPostCount = 0;

  const server = http.createServer(async (req, res) => {
    if (req.headers['x-kucode-token'] !== expectedToken) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (req.method === 'GET' && req.url === '/host-status') {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(statusPayload));
      return;
    }
    if (req.method === 'POST' && req.url === '/battery-settings') {
      batteryPostCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const prevPort = process.env.KUCODE_ADMIN_PORT;
  const prevToken = process.env.KUCODE_ADMIN_TOKEN;
  process.env.KUCODE_ADMIN_PORT = String(server.address().port);
  process.env.KUCODE_ADMIN_TOKEN = expectedToken;
  t.after(() => {
    if (prevPort === undefined) delete process.env.KUCODE_ADMIN_PORT;
    else process.env.KUCODE_ADMIN_PORT = prevPort;
    if (prevToken === undefined) delete process.env.KUCODE_ADMIN_TOKEN;
    else process.env.KUCODE_ADMIN_TOKEN = prevToken;
  });

  const infoCalls = [];
  let nextChoice;
  const mock = createMockVscode();
  mock.vscode.window.showInformationMessage = async (msg, ...items) => {
    infoCalls.push({ msg, items });
    return nextChoice;
  };

  const ext = loadExtensionWithMockVscode(mock.vscode);
  const store = new Map();
  const globalState = {
    get: (k) => store.get(k),
    update: async (k, v) => {
      if (v === undefined) store.delete(k);
      else store.set(k, v);
    },
  };
  const ctx = { subscriptions: [], globalState };

  // Activate while batteryOptIgnored is true -> no prompt
  ext.activate(ctx);
  t.after(() => ext.deactivate());
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(infoCalls.length, 0);
  assert.equal(store.get('kucode.batteryPromptLastVersion'), undefined);

  // Prompt when batteryOptIgnored === false and open settings on choice
  statusPayload = { state: 'READY', batteryOptIgnored: false, notificationsEnabled: true, hasAllFilesAccess: true };
  nextChoice = '設定を開く';
  assert.equal(await ext.maybePromptBatteryOptimization(ctx), true);
  assert.equal(infoCalls.length, 1);
  assert.deepEqual(infoCalls[0].items, ['設定を開く', '今後表示しない']);
  assert.equal(store.get('kucode.batteryPromptLastVersion'), '0.13.1');
  assert.equal(batteryPostCount, 1);

  // Already prompted for 0.13.1 -> skipped
  assert.equal(await ext.maybePromptBatteryOptimization(ctx), false);
  assert.equal(infoCalls.length, 1);

  // Version bump -> prompt again, dismiss permanently
  store.set('kucode.batteryPromptLastVersion', '0.10.3');
  nextChoice = '今後表示しない';
  assert.equal(await ext.maybePromptBatteryOptimization(ctx), true);
  assert.equal(infoCalls.length, 2);
  assert.equal(store.get('kucode.batteryPromptDismissed'), true);

  store.delete('kucode.batteryPromptLastVersion');
  assert.equal(await ext.maybePromptBatteryOptimization(ctx), false);
  assert.equal(infoCalls.length, 2);

  // Deactivate cancels in-flight prompt
  const freshStore = new Map();
  const freshCtx = {
    subscriptions: [],
    globalState: {
      get: (k) => freshStore.get(k),
      update: async (k, v) => freshStore.set(k, v),
    },
  };
  delayMs = 120;
  const inflight = ext.maybePromptBatteryOptimization(freshCtx);
  await new Promise((r) => setTimeout(r, 25));
  await ext.deactivate();
  assert.equal(await inflight, false);
  assert.equal(infoCalls.length, 2);
});

test('multi-agent hub wires shared sessionManager, Mission Control, cycling/jump commands, live acpStatusItem telemetry, and cleanup on deactivate', async (t) => {
  const { EventEmitter } = require('node:events');

  let createdManagers = [];
  let createdProviders = [];
  let createdPanels = [];

  class MockSessionManager extends EventEmitter {
    constructor(opts) {
      super();
      this.options = opts;
      this.disposed = false;
      this.summary = {
        totalCount: 0,
        liveCount: 0,
        runningCount: 0,
        waitingCount: 0,
        unreadCount: 0,
        overlapCount: 0,
        maxConcurrentSessions: 4,
        waitingSessions: [],
      };
      this.sessions = [
        { localId: 'sess-1', agentId: 'antigravity', title: 'First', state: 'idle', connected: true, createdAt: 100, lastInteractionAt: 100 },
        { localId: 'sess-2', agentId: 'copilot', title: 'Second', state: 'running', connected: true, createdAt: 200, lastInteractionAt: 200 },
        { localId: 'sess-3', agentId: 'gemini', title: 'Third', state: 'awaiting_approval', connected: true, createdAt: 300, lastInteractionAt: 300 },
      ];
      this.waitingQueue = [{ localId: 'sess-3', permId: 'perm-3' }];
      createdManagers.push(this);
    }
    getFleetStatusSummary() {
      return { ...this.summary };
    }
    getNextWaitingSession(afterId) {
      if (this.waitingQueue.length === 0) return null;
      const idx = this.waitingQueue.findIndex((w) => w.localId === afterId);
      if (idx === -1) return this.waitingQueue[0];
      return this.waitingQueue[(idx + 1) % this.waitingQueue.length];
    }
    getWaitingSessions() {
      return [...this.waitingQueue];
    }
    listFleetSummaries() {
      // Intentionally return sorted by lastInteractionAt DESC to verify cycling stays stable when focus bumps lastInteractionAt
      return [...this.sessions].sort((a, b) => b.lastInteractionAt - a.lastInteractionAt);
    }
    async dispose() {
      this.disposed = true;
    }
  }

  class MockChatViewProvider {
    constructor(opts) {
      this.options = opts;
      this.sessionManager = opts.sessionManager;
      this.extensionVersion = opts.extensionVersion;
      this.focusedSessionId = 'sess-1';
      this.currentLocalSessionId = 'sess-1';
      this.focusCalls = [];
      this.disposed = false;
      createdProviders.push(this);
    }
    async focusSession(localId) {
      this.focusCalls.push(localId);
      this.focusedSessionId = localId;
      this.currentLocalSessionId = localId;
      const mgr = this.sessionManager;
      const found = mgr && mgr.sessions.find((s) => s.localId === localId);
      if (found) found.lastInteractionAt = Date.now() + this.focusCalls.length;
    }
    async dispose() {
      this.disposed = true;
    }
  }

  class MockMissionControlPanel {
    constructor(opts) {
      this.options = opts;
      this.openCalls = [];
      this.disposed = false;
      createdPanels.push(this);
    }
    async openOrReveal(args) {
      this.openCalls.push(args);
      return { revealed: true, args };
    }
    dispose() {
      this.disposed = true;
    }
  }

  const mock = createMockVscode({
    createWebviewPanel() {
      return { dispose() {} };
    },
  });
  const ext = loadExtensionWithMockVscode(mock.vscode, {
    acpWebviewMock: {
      AcpChatViewProvider: MockChatViewProvider,
      AcpSessionManager: MockSessionManager,
      AcpMissionControlPanel: MockMissionControlPanel,
    },
  });

  assert.equal(ext.AcpSessionManager, MockSessionManager);
  assert.equal(ext.AcpMissionControlPanel, MockMissionControlPanel);
  for (const fnName of [
    'openAgentMissionControlCommand',
    'jumpToWaitingAcpSessionCommand',
    'prevAcpSessionCommand',
    'nextAcpSessionCommand',
  ]) {
    assert.equal(typeof ext[fnName], 'function');
  }

  const ctx = { subscriptions: [] };
  ext.activate(ctx);
  t.after(async () => { await ext.deactivate(); });

  assert.equal(createdManagers.length, 1);
  assert.equal(createdProviders.length, 1);
  assert.equal(createdPanels.length, 1);

  const mgr = createdManagers[0];
  const provider = createdProviders[0];
  const mcPanel = createdPanels[0];

  assert.equal(mgr.options.extensionVersion, '0.13.1');
  assert.equal(provider.options.extensionVersion, '0.13.1');
  assert.equal(provider.options.sessionManager, mgr);
  assert.equal(mcPanel.options.extensionVersion, '0.13.1');
  assert.equal(mcPanel.options.sessionManager, mgr);

  // Sidebar openMissionControl hook triggers Mission Control
  await provider.options.onOpenMissionControl({ mode: 'split', focusSessionId: 'sess-2' });
  assert.deepEqual(mcPanel.openCalls.at(-1), { mode: 'split', focusSessionId: 'sess-2' });

  // Mission Control command and menu entry
  await mock.commands.get('kucode.openAgentMissionControl')({ mode: 'single' });
  assert.deepEqual(mcPanel.openCalls.at(-1), { mode: 'single' });

  mock.setQuickPick((items) => items.find((it) => /Mission Control/.test(it.label)));
  await mock.commands.get('kucode.openMenu')();
  assert.equal(mcPanel.openCalls.length, 3);

  // Mission Control onFocusSidebarSession opens ACP chat and focuses target session
  await mcPanel.options.onFocusSidebarSession('sess-2');
  assert.ok(mock.executedCommands.includes('kucode.acpChatView.focus'));
  assert.equal(provider.currentLocalSessionId, 'sess-2');

  // StatusBarItem index 0 & index 1 transitions: idle -> running -> waiting -> done -> idle
  assert.equal(mock.statusItems.length, 2);
  const acpStatus = mock.statusItems[1];
  assert.equal(acpStatus.text, '$(hubot) ACP');
  assert.equal(acpStatus.command, 'kucode.openAgentMissionControl');
  assert.equal(acpStatus.backgroundColor, undefined);

  mgr.summary = { waitingCount: 0, runningCount: 2, unreadCount: 0, overlapCount: 0 };
  mgr.emit('fleetChanged', mgr.summary);
  assert.equal(acpStatus.text, '$(hubot) ACP: 2 running');
  assert.equal(acpStatus.command, 'kucode.openAgentMissionControl');
  assert.equal(acpStatus.backgroundColor, undefined);

  mgr.summary = { waitingCount: 1, runningCount: 1, unreadCount: 0, overlapCount: 1 };
  mgr.emit('fleetChanged', mgr.summary);
  assert.equal(acpStatus.text, '$(warning) ACP: 1 approval (1 running)');
  assert.equal(acpStatus.command, 'kucode.jumpToWaitingAcpSession');
  assert.equal(acpStatus.backgroundColor?.id, 'statusBarItem.warningBackground');
  assert.match(acpStatus.tooltip, /Overlap: 1/);

  mgr.summary = { waitingCount: 0, runningCount: 0, unreadCount: 3, overlapCount: 0 };
  mgr.emit('fleetChanged', mgr.summary);
  assert.equal(acpStatus.text, '$(check) ACP: 3 done');
  assert.equal(acpStatus.command, 'kucode.openAgentMissionControl');
  assert.equal(acpStatus.backgroundColor, undefined);

  mgr.summary = { waitingCount: 0, runningCount: 0, unreadCount: 0, overlapCount: 0 };
  mgr.emit('fleetChanged', mgr.summary);
  assert.equal(acpStatus.text, '$(hubot) ACP');
  assert.equal(acpStatus.command, 'kucode.openAgentMissionControl');
  assert.equal(acpStatus.backgroundColor, undefined);

  // jumpToWaitingAcpSession focuses waiting session & informs when none
  mock.executedCommands.length = 0;
  await mock.commands.get('kucode.jumpToWaitingAcpSession')();
  assert.ok(mock.executedCommands.includes('kucode.acpChatView.focus'));
  assert.equal(provider.currentLocalSessionId, 'sess-3');

  mgr.waitingQueue = [];
  await mock.commands.get('kucode.jumpToWaitingAcpSession')();
  assert.match(mock.infoMessages.at(-1), /承認待ち/);

  // prev/next cycle deterministically across all 3 sessions even when lastInteractionAt updates
  await provider.focusSession('sess-1');
  await mock.commands.get('kucode.nextAcpSession')();
  assert.equal(provider.currentLocalSessionId, 'sess-2');
  await mock.commands.get('kucode.nextAcpSession')();
  assert.equal(provider.currentLocalSessionId, 'sess-3');
  await mock.commands.get('kucode.nextAcpSession')();
  assert.equal(provider.currentLocalSessionId, 'sess-1');
  await mock.commands.get('kucode.prevAcpSession')();
  assert.equal(provider.currentLocalSessionId, 'sess-3');

  // Deactivate disposes panel, provider, sessionManager, status item, and unsubscribes fleetChanged
  assert.equal(mgr.listenerCount('fleetChanged'), 1);
  await ext.deactivate();
  assert.equal(mcPanel.disposed, true);
  assert.equal(provider.disposed, true);
  assert.equal(mgr.disposed, true);
  assert.equal(acpStatus.shown, false);
  assert.equal(acpStatus.disposed, true);
  assert.equal(mgr.listenerCount('fleetChanged'), 0);
});

test('multi-agent hub guards minimal StatusBarItem, missing ThemeColor, and missing createWebviewPanel', async (t) => {
  const { EventEmitter } = require('node:events');

  let minMgr = null;
  class MinimalMockManager extends EventEmitter {
    constructor() {
      super();
      this.summary = { waitingCount: 0, runningCount: 0, unreadCount: 0, overlapCount: 0 };
      minMgr = this;
    }
    getFleetStatusSummary() {
      return this.summary;
    }
    dispose() {}
  }

  class MinimalMockPanel {
    async openOrReveal() {
      throw new Error('Should not call openOrReveal when createWebviewPanel is absent');
    }
    dispose() {}
  }

  class MinimalMockProvider {
    constructor(opts) {
      this.extensionVersion = opts.extensionVersion;
    }
    dispose() {}
  }

  const minMock = createMockVscode({
    minimalStatusBarMock: true,
    omitThemeColor: true,
  });
  const ext = loadExtensionWithMockVscode(minMock.vscode, {
    acpWebviewMock: {
      AcpChatViewProvider: MinimalMockProvider,
      AcpSessionManager: MinimalMockManager,
      AcpMissionControlPanel: MinimalMockPanel,
    },
  });

  ext.activate({ subscriptions: [] });
  t.after(async () => { await ext.deactivate(); });

  assert.equal(minMock.statusItems.length, 2);
  const acpStatus = minMock.statusItems[1];
  assert.equal(acpStatus.hide, undefined);
  assert.equal(minMock.vscode.ThemeColor, undefined);

  // Trigger waiting state without ThemeColor -> no throw, backgroundColor stays undefined
  minMgr.summary = { waitingCount: 1, runningCount: 0, unreadCount: 0, overlapCount: 0 };
  assert.doesNotThrow(() => minMgr.emit('fleetChanged', minMgr.summary));
  assert.equal(acpStatus.command, 'kucode.jumpToWaitingAcpSession');
  assert.equal(acpStatus.backgroundColor, undefined);

  await assert.doesNotReject(() => minMock.commands.get('kucode.openAgentMissionControl')());
  assert.match(minMock.infoMessages.at(-1), /Mission Control/);

  // Deactivate cleanly without .hide()
  await assert.doesNotReject(() => ext.deactivate());
  assert.ok(acpStatus.shown);
});

test('AC-5 test harness isolates KUCODE_ADMIN_PORT, KUCODE_ADMIN_TOKEN, and TRACEPARENT from live host', async () => {
  assert.equal(process.env.KUCODE_ADMIN_PORT, undefined);
  assert.equal(process.env.KUCODE_ADMIN_TOKEN, undefined);
  assert.equal(process.env.TRACEPARENT, undefined);

  const mock = createMockVscode();
  const ext = loadExtensionWithMockVscode(mock.vscode);
  const store = new Map();
  const ctx = {
    subscriptions: [],
    globalState: { get: (k) => store.get(k), update: async (k, v) => store.set(k, v) },
  };
  assert.equal(await ext.maybePromptBatteryOptimization(ctx), false);
  ext.reportHostEvent('INFO', 'test', 'should not send');
  assert.equal(await ext.reportHostSpan({ name: 'test' }), null);
});

test('kucode.exportToDownloads and kucode.shareViaAndroid handle Explorer URIs, activeTextEditor fallback, errors, and token redaction', async (t) => {
  const expectedToken = 'export-' + 'share-secret-' + 'token-99';
  const requests = [];
  let mode = 'ok';

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      if (req.headers['x-kucode-token'] !== expectedToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: 1, state: 'failed', message: 'Forbidden' }));
        return;
      }
      requests.push({
        method: req.method,
        url: req.url,
        contentType: req.headers['content-type'],
        body: rawBody ? JSON.parse(rawBody) : null,
      });

      if (mode === 'leak-json-error') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: 1,
          state: 'failed',
          message: 'Internal error with token ' + expectedToken,
        }));
        return;
      }
      if (mode === 'leak-plain-error') {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('Bridge unavailable ' + expectedToken);
        return;
      }
      if (mode === 'foreground-409') {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: 1,
          state: 'failed',
          message: 'Keep KuCode in foreground to open Android share sheet.',
        }));
        return;
      }
      if (mode === 'failed-200') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: 1,
          state: 'failed',
          message: 'Unexpected failure ' + expectedToken,
        }));
        return;
      }
      if (mode === 'ok-no-message') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: 1,
          state: req.url === '/api/v1/android/export' ? 'exported' : 'shared',
        }));
        return;
      }

      if (req.method === 'POST' && req.url === '/api/v1/android/export') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: 1,
          state: 'exported',
          relativePath: 'Download/KuCode',
          displayName: 'report.txt',
          mimeType: 'text/plain',
          bytes: 42,
          contentUri: 'content://media/external/downloads/123',
          message: 'Exported to Download/KuCode/report.txt',
        }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/v1/android/share') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: 1,
          state: 'shared',
          displayName: 'notes.md',
          mimeType: 'text/markdown',
          bytes: 18,
          contentUri: 'content://dev.koduki.kucode.diagnostic-share/file-share/uuid/notes.md',
          message: 'Opened Android share sheet for notes.md',
        }));
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  process.env.KUCODE_ADMIN_PORT = String(server.address().port);
  process.env.KUCODE_ADMIN_TOKEN = expectedToken;

  const mock = createMockVscode();
  // Ensure vscode.Uri constructor is absent in minimal mocks
  assert.equal(mock.vscode.Uri, undefined);
  const ext = loadExtensionWithMockVscode(mock.vscode);
  const subscriptions = [];
  ext.activate({ subscriptions });
  t.after(() => ext.deactivate());

  // 1. Explicit Explorer URI takes precedence over activeTextEditor (and preserves symlink path as-is)
  mock.vscode.window.activeTextEditor = {
    document: { uri: { scheme: 'file', fsPath: '/workspace/editor-active.txt' } },
  };
  const exportRes = await mock.commands.get('kucode.exportToDownloads')({
    scheme: 'file',
    fsPath: '/workspace/symlink-dir/report.txt',
  });
  assert.equal(exportRes.state, 'exported');
  assert.deepEqual(requests.at(-1), {
    method: 'POST',
    url: '/api/v1/android/export',
    contentType: 'application/json; charset=utf-8',
    body: { path: '/workspace/symlink-dir/report.txt' },
  });
  assert.equal(mock.infoMessages.at(-1), 'Exported to Download/KuCode/report.txt');

  // 2. Fallback to activeTextEditor.document.uri when invoked without Explorer URI
  mock.vscode.window.activeTextEditor = {
    document: { uri: { scheme: 'file', fsPath: '/workspace/notes.md' } },
  };
  const shareRes = await mock.commands.get('kucode.shareViaAndroid')();
  assert.equal(shareRes.state, 'shared');
  assert.deepEqual(requests.at(-1), {
    method: 'POST',
    url: '/api/v1/android/share',
    contentType: 'application/json; charset=utf-8',
    body: { path: '/workspace/notes.md' },
  });
  assert.equal(mock.infoMessages.at(-1), 'Opened Android share sheet for notes.md');

  // 3. Fallback success message when host omits message field
  mode = 'ok-no-message';
  await mock.commands.get('kucode.exportToDownloads')({ scheme: 'file', fsPath: '/workspace/a.txt' });
  assert.equal(mock.infoMessages.at(-1), 'Exported to Download/KuCode');
  await mock.commands.get('kucode.shareViaAndroid')({ scheme: 'file', fsPath: '/workspace/a.txt' });
  assert.equal(mock.infoMessages.at(-1), 'Opened Android share sheet');

  // 4. Missing file URI (no arg and no file activeTextEditor) shows error without hitting Host Bridge
  const requestCountBeforeMissing = requests.length;
  mock.vscode.window.activeTextEditor = undefined;
  assert.equal(await mock.commands.get('kucode.exportToDownloads')(), null);
  assert.equal(mock.errorMessages.length, 1);
  assert.equal(requests.length, requestCountBeforeMissing);

  mock.vscode.window.activeTextEditor = {
    document: { uri: { scheme: 'untitled', fsPath: '/workspace/untitled.txt' } },
  };
  assert.equal(await mock.commands.get('kucode.shareViaAndroid')({ scheme: 'untitled', fsPath: '' }), null);
  assert.equal(mock.errorMessages.length, 2);
  assert.equal(requests.length, requestCountBeforeMissing);

  // 5. 409 foreground error extracts structured message cleanly
  mode = 'foreground-409';
  assert.equal(
    await mock.commands.get('kucode.shareViaAndroid')({ scheme: 'file', fsPath: '/workspace/notes.md' }),
    null
  );
  assert.match(mock.errorMessages.at(-1), /Keep KuCode in foreground to open Android share sheet\./);

  // 6. Redacts KUCODE_ADMIN_TOKEN across JSON errors, plain-text HTTP errors, and state=failed responses
  mode = 'leak-json-error';
  await mock.commands.get('kucode.exportToDownloads')({ scheme: 'file', fsPath: '/workspace/notes.md' });
  assert.equal(mock.errorMessages.at(-1).includes(expectedToken), false);
  assert.match(mock.errorMessages.at(-1), /\[REDACTED\]/);

  mode = 'leak-plain-error';
  await mock.commands.get('kucode.shareViaAndroid')({ scheme: 'file', fsPath: '/workspace/notes.md' });
  assert.equal(mock.errorMessages.at(-1).includes(expectedToken), false);
  assert.match(mock.errorMessages.at(-1), /\[REDACTED\]/);

  mode = 'failed-200';
  await mock.commands.get('kucode.exportToDownloads')({ scheme: 'file', fsPath: '/workspace/notes.md' });
  assert.equal(mock.errorMessages.at(-1).includes(expectedToken), false);
  assert.match(mock.errorMessages.at(-1), /\[REDACTED\]/);

  // 7. Never emit raw filenames or tokens to Flight Recorder (/event or /span)
  assert.equal(requests.some((r) => r.url === '/event' || r.url === '/span'), false);
});

