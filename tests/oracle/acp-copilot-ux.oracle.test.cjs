'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');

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
const RUNTIME_INSTALLER_PATH = path.join(
  REPO_ROOT,
  'android/app/src/main/java/dev/koduki/kucode/RuntimeInstaller.kt'
);

async function withLoopbackServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    return await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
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

async function waitForCondition(fn, timeoutMs = 4000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function waitForMessageSince(messages, startIdx, predicate, timeoutMs = 5000, label = 'message') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let i = startIdx; i < messages.length; i++) {
      if (predicate(messages[i], i)) return { msg: messages[i], index: i };
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  const seen = messages.slice(startIdx).map((m) => m && m.type);
  throw new Error(`Timed out waiting for ${label}; seen from index ${startIdx}: ${JSON.stringify(seen)}`);
}

function createMockAcpAgent(dir, options = {}) {
  const name = options.name || 'mock-acp-ux-agent.cjs';
  const scriptPath = path.join(dir, name);
  const logPath = path.join(dir, `${name}.log.jsonl`);
  const pidPath = path.join(dir, `${name}.pids`);
  const supportsLoad = Boolean(options.supportsLoad);
  const supportsList = Boolean(options.supportsList);
  const agentLabel = options.agentLabel || 'Oracle Mock ACP';

  const script = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const LOG_PATH = ${JSON.stringify(logPath)};
const PID_PATH = ${JSON.stringify(pidPath)};
const SUPPORTS_LOAD = ${JSON.stringify(supportsLoad)};
const SUPPORTS_LIST = ${JSON.stringify(supportsList)};
const AGENT_LABEL = ${JSON.stringify(agentLabel)};

fs.appendFileSync(PID_PATH, String(process.pid) + '\\n', 'utf8');

function record(entry) {
  fs.appendFileSync(LOG_PATH, JSON.stringify(entry) + '\\n', 'utf8');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));

let nextReqId = 1;
let sessionSeq = 0;
let currentSessionId = 'sess-init-0';
let currentCwd = process.cwd();
let cancelled = false;
const pending = new Map();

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

function sendTextChunk(text) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: currentSessionId,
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
      if (msg.error) p.reject(new Error(msg.error.message || 'client error'));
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
        agentInfo: { name: AGENT_LABEL, version: '1.0.0' },
        agentCapabilities: {
          loadSession: SUPPORTS_LOAD,
          ...(SUPPORTS_LIST ? { listSessions: true, sessionCapabilities: { list: {} } } : {}),
        },
        authMethods: [],
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    sessionSeq += 1;
    currentSessionId = 'sess-' + AGENT_LABEL.replace(/[^a-zA-Z0-9]/g, '') + '-' + sessionSeq;
    if (msg.params && msg.params.cwd) currentCwd = msg.params.cwd;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: currentSessionId,
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            currentValue: 'default',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'fast', name: 'Fast' },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/load') {
    if (!SUPPORTS_LOAD) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'session/load unsupported' },
      });
      return;
    }
    currentSessionId = String((msg.params && msg.params.sessionId) || currentSessionId);
    if (msg.params && msg.params.cwd) currentCwd = msg.params.cwd;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: currentSessionId,
        configOptions: [],
      },
    });
    return;
  }

  if (msg.method === 'session/list') {
    if (!SUPPORTS_LIST) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: 'session/list unsupported' },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessions: [
          { sessionId: currentSessionId, cwd: currentCwd, title: 'Listed Session' },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    cancelled = true;
    return;
  }

  if (msg.method === 'session/prompt') {
    cancelled = false;
    const text = ((msg.params && msg.params.prompt) || []).map((b) => b.text || '').join('\\n');

    if (text.includes('TRIGGER_ASK_SAFE_EDIT')) {
      const permRes = await callClient('session/request_permission', {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: 'tc-ask-safe-edit',
          title: 'Edit safe.txt',
          kind: 'edit',
          status: 'pending',
          locations: [{ path: 'safe.txt' }],
          rawInput: { path: 'safe.txt' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      record({ event: 'perm_result', toolCallId: 'tc-ask-safe-edit', result: permRes });
      sendTextChunk('SAFE_EDIT_PERM=' + JSON.stringify(permRes));
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text.includes('TRIGGER_AUTO_PERM_TEST')) {
      const safeRes = await callClient('session/request_permission', {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: 'tc-auto-edit',
          title: 'Edit safe.txt',
          kind: 'edit',
          status: 'pending',
          locations: [{ path: 'safe.txt' }],
          rawInput: { path: 'safe.txt' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      record({ event: 'perm_result', toolCallId: 'tc-auto-edit', result: safeRes });

      const execRes = await callClient('session/request_permission', {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: 'tc-auto-exec',
          title: 'Run shell command',
          kind: 'execute',
          status: 'pending',
          rawInput: { command: 'echo dangerous' },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      record({ event: 'perm_result', toolCallId: 'tc-auto-exec', result: execRes });
      sendTextChunk('AUTO_TEST_DONE');
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
      return;
    }

    if (text.includes('TRIGGER_WRITE_DIFF_UNDO')) {
      const notesPath = path.join(currentCwd, 'notes.txt');
      const createdPath = path.join(currentCwd, 'created.txt');
      await callClient('fs/write_text_file', {
        sessionId: currentSessionId,
        path: notesPath,
        content: 'FIRST_EDIT\\n',
      });
      await callClient('fs/write_text_file', {
        sessionId: currentSessionId,
        path: notesPath,
        content: 'SECOND_EDIT\\n',
      });
      await callClient('fs/write_text_file', {
        sessionId: currentSessionId,
        path: createdPath,
        content: 'BRAND_NEW_CONTENT\\n',
      });
      sendTextChunk('FILES_WRITTEN');
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    const singleMatch = text.match(/TRIGGER_WRITE_SINGLE:([^:\\s]+):([^\\n]+)/);
    if (singleMatch) {
      const targetPath = path.join(currentCwd, singleMatch[1]);
      await callClient('fs/write_text_file', {
        sessionId: currentSessionId,
        path: targetPath,
        content: singleMatch[2] + '\\n',
      });
      sendTextChunk('SINGLE_WRITTEN');
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text.includes('TRIGGER_SLOW_TURN')) {
      for (let i = 0; i < 18; i++) {
        if (cancelled) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      if (cancelled) {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
      } else {
        sendTextChunk('SLOW_DONE');
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
      return;
    }

    sendTextChunk('OK: ' + text);
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return {
    scriptPath,
    logPath,
    pidPath,
    readLog() {
      if (!fs.existsSync(logPath)) return [];
      return fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
    killTracked() {
      if (!fs.existsSync(pidPath)) return;
      const pids = fs.readFileSync(pidPath, 'utf8').trim().split('\n').filter(Boolean);
      for (const rawPid of pids) {
        const pid = Number(rawPid);
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 'SIGKILL'); } catch (_) {}
        }
      }
    },
  };
}

function createMockVscode(options = {}) {
  const workspaceRoot = options.workspaceRoot || os.tmpdir();
  const executedCommands = [];
  const registeredCommands = new Map();
  const configUpdates = [];
  const snapshotProviders = new Map();
  const codeActionProviders = [];
  const activeEditorListeners = [];
  const selectionListeners = [];
  const appliedEdits = [];
  const errorMessages = [];
  const infoMessages = [];
  const quickPickCalls = [];

  class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  }

  class Range {
    constructor(startLine, startChar, endLine, endChar) {
      if (typeof startLine === 'object' && startLine !== null) {
        this.start = startLine;
        this.end = startChar;
      } else {
        this.start = new Position(startLine, startChar);
        this.end = new Position(endLine, endChar);
      }
      this.isEmpty = this.start.line === this.end.line && this.start.character === this.end.character;
    }
  }

  class Selection extends Range {
    constructor(anchorLine, anchorChar, activeLine, activeChar) {
      super(anchorLine, anchorChar, activeLine, activeChar);
      this.anchor = this.start;
      this.active = this.end;
    }
  }

  const Uri = {
    file(fsPath) {
      return {
        scheme: 'file',
        authority: '',
        path: fsPath,
        fsPath,
        query: '',
        fragment: '',
        toString() {
          return `file://${fsPath}`;
        },
        with(change) {
          return Object.assign({}, this, change);
        },
      };
    },
    parse(str) {
      const u = new URL(str);
      const fsPath = decodeURIComponent(u.pathname);
      return {
        scheme: u.protocol.replace(/:$/, ''),
        authority: u.host,
        path: fsPath,
        fsPath,
        query: u.search ? u.search.slice(1) : '',
        fragment: u.hash ? u.hash.slice(1) : '',
        toString() {
          return str;
        },
      };
    },
    from(parts) {
      const scheme = parts.scheme || 'file';
      const pathStr = parts.path || '';
      const query = parts.query || '';
      const fragment = parts.fragment || '';
      return {
        scheme,
        authority: parts.authority || '',
        path: pathStr,
        fsPath: pathStr,
        query,
        fragment,
        toString() {
          return `${scheme}://${parts.authority || ''}${pathStr}${query ? `?${query}` : ''}${fragment ? `#${fragment}` : ''}`;
        },
      };
    },
    joinPath(base, ...segments) {
      return Uri.file(path.join(base.fsPath || base.path, ...segments));
    },
  };

  class WorkspaceEdit {
    constructor() {
      this.edits = [];
    }
    replace(uri, range, newText) {
      this.edits.push({ type: 'replace', uri, range, newText });
    }
    insert(uri, pos, newText) {
      this.edits.push({ type: 'insert', uri, pos, newText });
    }
    delete(uri, range) {
      this.edits.push({ type: 'delete', uri, range });
    }
  }

  class CodeAction {
    constructor(title, kind) {
      this.title = title;
      this.kind = kind;
      this.diagnostics = [];
      this.isPreferred = false;
      this.command = undefined;
    }
  }

  class Diagnostic {
    constructor(range, message, severity = 0) {
      this.range = range;
      this.message = message;
      this.severity = severity;
    }
  }

  class TabInputText {
    constructor(uri) {
      this.uri = uri;
    }
  }

  class EventEmitter {
    constructor() {
      this.listeners = [];
      this.event = (fn) => {
        this.listeners.push(fn);
        return { dispose: () => {} };
      };
    }
    fire(data) {
      for (const fn of this.listeners) fn(data);
    }
    dispose() {
      this.listeners = [];
    }
  }

  const state = {
    webviewProvider: null,
    diagEntries: options.diagnostics || [],
  };

  const defaultAgents = options.agents || {};
  const permInspect = options.permissionInspect || { defaultValue: 'ask', globalValue: 'ask' };
  const defaultAgentId = options.defaultAgent || Object.keys(defaultAgents)[0] || 'antigravity';

  const mockVscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { Notification: 15, SourceControl: 1, Window: 10 },
    EndOfLine: { LF: 1, CRLF: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    CodeActionKind: {
      QuickFix: { value: 'quickfix' },
      Refactor: { value: 'refactor' },
      Source: { value: 'source' },
      Empty: { value: '' },
    },
    TreeItem: class TreeItem { constructor(label) { this.label = label; } },
    TreeItemCollapsibleState: { None: 0 },
    ThemeIcon: class ThemeIcon { constructor(id) { this.id = id; } },
    Position,
    Range,
    Selection,
    Uri,
    WorkspaceEdit,
    CodeAction,
    Diagnostic,
    TabInputText,
    EventEmitter,
    workspace: {
      isTrusted: options.isTrusted !== undefined ? options.isTrusted : true,
      workspaceFolders: options.workspaceFolders !== undefined
        ? options.workspaceFolders
        : [{ uri: Uri.file(workspaceRoot) }],
      textDocuments: options.textDocuments || [],
      getConfiguration(section) {
        return {
          inspect(key) {
            const norm = String(key || '').replace(/^kucode\./, '');
            if (norm === 'acp.defaultAgent') {
              return { defaultValue: defaultAgentId, globalValue: defaultAgentId };
            }
            if (norm === 'acp.permissionMode') {
              return permInspect;
            }
            if (norm === 'acp.agents') {
              return { defaultValue: {}, globalValue: defaultAgents };
            }
            return { defaultValue: undefined };
          },
          get(key) {
            const norm = String(key || '').replace(/^kucode\./, '');
            if (norm === 'acp.defaultAgent') return defaultAgentId;
            if (norm === 'acp.permissionMode') return permInspect.globalValue || permInspect.defaultValue || 'ask';
            if (norm === 'acp.agents') return defaultAgents;
            return undefined;
          },
          async update(key, value, target) {
            configUpdates.push({ section, key, value, target });
            const norm = String(key || '').replace(/^kucode\./, '');
            if (norm === 'acp.permissionMode' && target === mockVscode.ConfigurationTarget.Global) {
              permInspect.globalValue = value;
            }
          },
        };
      },
      registerTextDocumentContentProvider(scheme, provider) {
        snapshotProviders.set(scheme, provider);
        return { dispose() {} };
      },
      async findFiles(include, exclude, maxResults) {
        if (options.findFilesHandler) {
          return options.findFilesHandler(include, exclude, maxResults);
        }
        return [];
      },
      async applyEdit(edit) {
        appliedEdits.push(edit);
        return true;
      },
      async openTextDocument(uriOrPath) {
        const fsPath = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
        const text = fs.existsSync(fsPath) ? fs.readFileSync(fsPath, 'utf8') : '';
        return {
          uri: Uri.file(fsPath),
          fileName: fsPath,
          languageId: path.extname(fsPath).slice(1) || 'plaintext',
          lineCount: text.split('\n').length,
          getText() { return text; },
          async save() { return true; },
        };
      },
      asRelativePath(uriOrPath) {
        const fsPath = typeof uriOrPath === 'string' ? uriOrPath : (uriOrPath && uriOrPath.fsPath) || '';
        return path.relative(workspaceRoot, fsPath);
      },
      onDidGrantWorkspaceTrust() { return { dispose() {} }; },
      onDidChangeConfiguration() { return { dispose() {} }; },
    },
    window: {
      activeTextEditor: options.activeTextEditor || undefined,
      visibleTextEditors: options.visibleTextEditors || [],
      tabGroups: options.tabGroups || { all: [] },
      createStatusBarItem() { return { show() {}, dispose() {} }; },
      registerTreeDataProvider() { return { dispose() {} }; },
      registerWebviewViewProvider(id, provider) {
        if (id === 'kucode.acpChatView') state.webviewProvider = provider;
        return { dispose() {} };
      },
      onDidChangeActiveTextEditor(fn) {
        activeEditorListeners.push(fn);
        return { dispose() {} };
      },
      onDidChangeTextEditorSelection(fn) {
        selectionListeners.push(fn);
        return { dispose() {} };
      },
      showInformationMessage(msg) { infoMessages.push(msg); return Promise.resolve(undefined); },
      showWarningMessage(msg) { infoMessages.push(msg); return Promise.resolve(undefined); },
      showErrorMessage(msg) { errorMessages.push(msg); return Promise.resolve(undefined); },
      setStatusBarMessage() {},
      async showQuickPick(items, qpOptions) {
        quickPickCalls.push({ items, options: qpOptions });
        if (options.quickPickHandler) return options.quickPickHandler(items, qpOptions);
        return Array.isArray(items) ? items[0] : undefined;
      },
      async showTextDocument(doc) { return { document: doc }; },
    },
    languages: {
      getDiagnostics(uri) {
        if (uri) {
          const target = typeof uri === 'string' ? uri : uri.fsPath;
          const found = state.diagEntries.find(([u]) => u.fsPath === target);
          return found ? found[1] : [];
        }
        return state.diagEntries;
      },
      registerCodeActionsProvider(selector, provider, metadata) {
        codeActionProviders.push({ selector, provider, metadata });
        return { dispose() {} };
      },
    },
    commands: {
      registerCommand(id, fn) {
        registeredCommands.set(id, fn);
        return { dispose() {} };
      },
      async executeCommand(cmd, ...args) {
        executedCommands.push({ cmd, args });
      },
    },
    env: {
      clipboard: { async writeText() {} },
    },
  };

  return {
    mockVscode,
    executedCommands,
    registeredCommands,
    configUpdates,
    snapshotProviders,
    codeActionProviders,
    activeEditorListeners,
    selectionListeners,
    appliedEdits,
    errorMessages,
    infoMessages,
    quickPickCalls,
    setDiagnostics(entries) { state.diagEntries = entries; },
    getWebviewProvider() { return state.webviewProvider; },
  };
}

function loadToolsModules(mockVscode) {
  delete require.cache[TOOLS_EXT_PATH];
  delete require.cache[TOOLS_WEBVIEW_PATH];
  delete require.cache[TOOLS_CLIENT_PATH];

  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    const ext = require(TOOLS_EXT_PATH);
    const webviewMod = require(TOOLS_WEBVIEW_PATH);
    const clientMod = require(TOOLS_CLIENT_PATH);
    return { ext, webviewMod, clientMod };
  } finally {
    Module._load = origLoad;
  }
}

function createGlobalState(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    get(key, defaultValue) {
      return store.has(key) ? store.get(key) : defaultValue;
    },
    async update(key, value) {
      if (value === undefined) store.delete(key);
      else store.set(key, value);
    },
    keys() {
      return Array.from(store.keys());
    },
  };
}

function attachWebview(provider, overrides = {}) {
  const postedMessages = [];
  let messageListener = null;
  const webviewView = {
    visible: overrides.visible !== undefined ? overrides.visible : true,
    showCalls: [],
    webview: {
      cspSource: 'vscode-webview://oracle-acp-ux',
      html: '',
      options: {},
      postMessage(msg) {
        postedMessages.push(msg);
        return Promise.resolve(true);
      },
      onDidReceiveMessage(fn) {
        messageListener = fn;
        return { dispose() {} };
      },
    },
    onDidDispose() { return { dispose() {} }; },
    show(preserveFocus) { webviewView.showCalls.push({ preserveFocus }); },
  };
  provider.resolveWebviewView(webviewView);
  assert.equal(typeof messageListener, 'function', 'resolveWebviewView must register onDidReceiveMessage listener');
  return {
    webviewView,
    postedMessages,
    sendFromWebview(msg) {
      return messageListener(msg);
    },
  };
}

// ---------------------------------------------------------------------------
// AC-1: Right Secondary Side Bar manifest, Kotlin defaults/migration, extension docking
// ---------------------------------------------------------------------------
test('[AC-1] Manifest, PosixRuntimeConfig, RuntimeInstaller migration, and extension.js Right Secondary Side Bar docking/toggle contracts', async (t) => {
  // 1. kucode-tools/package.json contract
  const pkg = JSON.parse(fs.readFileSync(TOOLS_PKG_PATH, 'utf8'));
  assert.equal(pkg.capabilities?.untrustedWorkspaces?.supported, 'limited');

  const commands = pkg.contributes?.commands || [];
  const toggleCmd = commands.find((c) => c.command === 'kucode.toggleAcpChat');
  assert.ok(toggleCmd, 'package.json must contribute kucode.toggleAcpChat');
  assert.equal(toggleCmd.icon, '$(comment-discussion)');
  const fixDiagCmd = commands.find((c) => c.command === 'kucode.askAcpFixDiagnostics');
  assert.ok(fixDiagCmd, 'package.json must contribute kucode.askAcpFixDiagnostics');

  const keybindings = pkg.contributes?.keybindings || [];
  assert.ok(
    keybindings.some(
      (kb) => kb.command === 'kucode.toggleAcpChat' && String(kb.key || '').toLowerCase() === 'ctrl+alt+i'
    ),
    'package.json must bind ctrl+alt+i to kucode.toggleAcpChat'
  );

  const editorTitleMenus = pkg.contributes?.menus?.['editor/title'] || [];
  assert.ok(
    editorTitleMenus.some((m) => m.command === 'kucode.toggleAcpChat'),
    'package.json must contribute editor/title menu entry for kucode.toggleAcpChat'
  );

  const views = pkg.contributes?.views?.kucode || [];
  assert.ok(views.some((v) => v.id === 'kucode.acpChatView' && v.type === 'webview'));
  assert.ok(views.some((v) => v.id === 'kucode.menuView'));

  const props = pkg.contributes?.configuration?.properties || {};
  for (const key of ['kucode.acp.defaultAgent', 'kucode.acp.permissionMode', 'kucode.acp.agents']) {
    assert.equal(props[key]?.scope, 'application', `${key} must remain application-scoped`);
    assert.equal(props[key]?.restricted, true, `${key} must remain restricted: true`);
  }
  assert.equal(props['kucode.acp.permissionMode']?.default, 'ask');
  assert.deepEqual(props['kucode.acp.permissionMode']?.enum, ['ask', 'auto', 'allowAll']);

  // 2. PosixRuntimeConfig.kt contract
  const posixKt = fs.readFileSync(POSIX_CONFIG_PATH, 'utf8');
  assert.match(
    posixKt,
    /workbench\.secondarySideBar\.defaultVisibility["']?\s*,\s*["']visible["']/,
    'PosixRuntimeConfig.kt must default workbench.secondarySideBar.defaultVisibility to "visible"'
  );
  assert.match(
    posixKt,
    /chat\.disableAIFeatures["']?\s*,\s*true\b/,
    'PosixRuntimeConfig.kt must keep chat.disableAIFeatures = true'
  );
  assert.match(
    posixKt,
    /terminal\.integrated\.commandsToSkipShell[\s\S]{0,600}kucode\.toggleAcpChat/,
    'PosixRuntimeConfig.kt must include kucode.toggleAcpChat in terminal.integrated.commandsToSkipShell'
  );

  // 3. RuntimeInstaller.kt one-time migration contract
  const installerKt = fs.readFileSync(RUNTIME_INSTALLER_PATH, 'utf8');
  assert.match(
    installerKt,
    /\.migrated-secondary-sidebar-v0102/,
    'RuntimeInstaller.kt must use one-time marker .migrated-secondary-sidebar-v0102'
  );
  assert.match(
    installerKt,
    /workbench\.secondarySideBar\.defaultVisibility[\s\S]{0,1200}hidden[\s\S]{0,1200}visible/,
    'RuntimeInstaller.kt must migrate workbench.secondarySideBar.defaultVisibility from hidden to visible'
  );

  // 4. extension.js runtime docking & command registration
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-ux-ac1-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Case (a): without context.globalState -> startup docking MUST NOT fire
  {
    const harness = createMockVscode({ workspaceRoot: tmp });
    const { ext } = loadToolsModules(harness.mockVscode);
    ext.activate({ subscriptions: [] });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(
      harness.executedCommands.some((c) => c.cmd === 'workbench.action.moveViewToSecondarySideBar'),
      false,
      'Docking must NOT schedule when context.globalState is absent'
    );
    assert.ok(harness.registeredCommands.has('kucode.toggleAcpChat'));
    assert.ok(harness.registeredCommands.has('kucode.askAcpFixDiagnostics'));
    await ext.deactivate();
  }

  // Case (b): with context.globalState -> docks once, persists flag, toggles via toggleAuxiliaryBar when visible
  {
    const globalState = createGlobalState();
    const harness1 = createMockVscode({ workspaceRoot: tmp });
    const { ext: ext1 } = loadToolsModules(harness1.mockVscode);
    ext1.activate({ subscriptions: [], globalState });
    t.after(async () => { await ext1.deactivate(); });

    await waitForCondition(
      () => harness1.executedCommands.some((c) => c.cmd === 'workbench.action.moveViewToSecondarySideBar'),
      3000,
      'workbench.action.moveViewToSecondarySideBar execution'
    );
    assert.equal(
      globalState.get('kucode.acpChatView.dockedInSecondarySideBar'),
      true,
      'globalState must persist kucode.acpChatView.dockedInSecondarySideBar = true'
    );

    const provider1 = harness1.getWebviewProvider();
    assert.ok(provider1, 'AcpChatViewProvider must be registered');
    attachWebview(provider1, { visible: true });

    const toggleHandler = harness1.registeredCommands.get('kucode.toggleAcpChat');
    assert.equal(typeof toggleHandler, 'function');
    await toggleHandler();
    assert.ok(
      harness1.executedCommands.some((c) => c.cmd === 'workbench.action.toggleAuxiliaryBar'),
      'kucode.toggleAcpChat must execute workbench.action.toggleAuxiliaryBar when view is visible'
    );

    // Second activate with same globalState must NOT re-move view
    const harness2 = createMockVscode({ workspaceRoot: tmp });
    const { ext: ext2 } = loadToolsModules(harness2.mockVscode);
    ext2.activate({ subscriptions: [], globalState });
    t.after(async () => { await ext2.deactivate(); });
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      harness2.executedCommands.some((c) => c.cmd === 'workbench.action.moveViewToSecondarySideBar'),
      false,
      'Docking must be idempotent once kucode.acpChatView.dockedInSecondarySideBar is persisted'
    );
  }
});

// ---------------------------------------------------------------------------
// AC-2: 3-tier Permission Mode (ask/auto/allowAll) & fail-closed classifyAutoApprove
// ---------------------------------------------------------------------------
test('[AC-2] classifyAutoApprove fail-closes unsafe requests and E2E permissionMode enforces application scope, auto-approve, and session-only Switch to Auto', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-ux-ac2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(path.join(workspace, '.git', 'hooks'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'index.js'), 'const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'a.txt'), 'a\n', 'utf8');
  fs.writeFileSync(path.join(workspace, 'safe.txt'), 'safe\n', 'utf8');
  fs.writeFileSync(path.join(workspace, '.git', 'config'), '[core]\n', 'utf8');
  fs.writeFileSync(path.join(workspace, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside\n', 'utf8');
  fs.symlinkSync(outside, path.join(workspace, 'link-out'));

  const agent = createMockAcpAgent(tmp, { name: 'ac2-agent.cjs', agentLabel: 'AC2Agent' });
  t.after(() => agent.killTracked());

  const harness = createMockVscode({
    workspaceRoot: workspace,
    agents: {
      antigravity: { label: 'AC2 Mock', command: process.execPath, args: [agent.scriptPath], env: {} },
    },
    // Workspace tries to force allowAll; application scope MUST ignore it and stay 'ask'
    permissionInspect: {
      defaultValue: 'ask',
      globalValue: 'ask',
      workspaceValue: 'allowAll',
      workspaceFolderValue: 'allowAll',
    },
  });

  const { ext, clientMod } = loadToolsModules(harness.mockVscode);
  assert.ok(Array.isArray(clientMod.SAFE_AUTO_KINDS), 'acp-client.js must export SAFE_AUTO_KINDS');
  assert.ok(Array.isArray(clientMod.FORBIDDEN_AUTO_KINDS), 'acp-client.js must export FORBIDDEN_AUTO_KINDS');
  assert.equal(typeof clientMod.classifyAutoApprove, 'function', 'acp-client.js must export classifyAutoApprove');

  for (const k of ['read', 'edit', 'search', 'move', 'think']) {
    assert.ok(clientMod.SAFE_AUTO_KINDS.includes(k), `SAFE_AUTO_KINDS must include ${k}`);
  }
  for (const k of ['execute', 'terminal', 'shell', 'delete', 'fetch', 'other']) {
    assert.ok(clientMod.FORBIDDEN_AUTO_KINDS.includes(k), `FORBIDDEN_AUTO_KINDS must include ${k}`);
  }

  // 1. Safe workspace-confined requests allowed
  assert.equal(
    clientMod.classifyAutoApprove(
      { toolCall: { kind: 'read', locations: [{ path: 'src/index.js' }] } },
      workspace
    ).allowed,
    true
  );
  assert.equal(
    clientMod.classifyAutoApprove(
      { toolCall: { kind: 'EDIT', rawInput: { filePath: path.join(workspace, 'a.txt') } } },
      workspace
    ).allowed,
    true
  );
  assert.equal(
    clientMod.classifyAutoApprove(
      { toolCall: { kind: 'search', rawInput: { dir: 'src' } } },
      workspace
    ).allowed,
    true
  );
  assert.equal(
    clientMod.classifyAutoApprove(
      { toolCall: { kind: 'move', rawInput: { source: 'a.txt', destination: 'src/a.txt' } } },
      workspace
    ).allowed,
    true
  );
  assert.equal(
    clientMod.classifyAutoApprove({ toolCall: { kind: 'think', rawInput: {} } }, workspace).allowed,
    true
  );

  // 2. Fail-closed checks
  const unsafeCases = [
    ['execute kind', { toolCall: { kind: 'execute', rawInput: { command: 'ls' } } }],
    ['terminal kind', { toolCall: { kind: 'terminal', rawInput: {} } }],
    ['shell kind', { toolCall: { kind: 'shell', rawInput: {} } }],
    ['delete kind', { toolCall: { kind: 'delete', rawInput: { path: 'a.txt' } } }],
    ['fetch kind', { toolCall: { kind: 'fetch', rawInput: { url: 'https://example.com' } } }],
    ['other kind', { toolCall: { kind: 'other', rawInput: {} } }],
    ['empty kind', { toolCall: { kind: '', rawInput: { path: 'a.txt' } } }],
    ['unknown kind', { toolCall: { kind: 'deploy_prod', rawInput: { path: 'a.txt' } } }],
    ['rawInput command on read', { toolCall: { kind: 'read', rawInput: { path: 'a.txt', command: 'cat a.txt' } } }],
    ['rawInput url on search', { toolCall: { kind: 'search', rawInput: { url: 'https://evil.test' } } }],
    ['edit with no paths', { toolCall: { kind: 'edit', locations: [], rawInput: {} } }],
    ['read with no paths', { toolCall: { kind: 'read', locations: [], rawInput: {} } }],
    ['path traversal', { toolCall: { kind: 'edit', rawInput: { path: '../outside/secret.txt' } } }],
    ['symlink escape', { toolCall: { kind: 'read', rawInput: { path: 'link-out/secret.txt' } } }],
    ['.git/hooks/pre-commit', { toolCall: { kind: 'edit', rawInput: { path: '.git/hooks/pre-commit' } } }],
    ['.git/config', { toolCall: { kind: 'edit', locations: [{ path: '.git/config' }] } }],
  ];
  for (const [label, params] of unsafeCases) {
    const res = clientMod.classifyAutoApprove(params, workspace);
    assert.equal(res.allowed, false, `classifyAutoApprove must fail-close for ${label}, got: ${JSON.stringify(res)}`);
  }

  // 3. E2E with AcpChatViewProvider & real mock ACP stdio process
  ext.activate({ subscriptions: [] });
  t.after(async () => { await ext.deactivate(); });

  const provider = harness.getWebviewProvider();
  const { postedMessages, sendFromWebview } = attachWebview(provider);
  sendFromWebview({ type: 'ready' });
  const { msg: boot } = await waitForMessageSince(postedMessages, 0, (m) => m.type === 'bootstrap', 3000, 'bootstrap');
  assert.equal(boot.permissionMode, 'ask', 'Workspace permissionMode override must be ignored in favor of global/default');

  sendFromWebview({ type: 'connect' });
  await waitForMessageSince(postedMessages, 0, (m) => m.type === 'status' && m.state === 'connected', 4000, 'connected');

  // 3a. In 'ask' mode, safe edit still prompts with autoEligible: true; Switch to Auto (session) switches without global update
  let cursor = postedMessages.length;
  sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_ASK_SAFE_EDIT' });
  const { msg: askPermReq } = await waitForMessageSince(
    postedMessages,
    cursor,
    (m) => m.type === 'permissionRequest',
    4000,
    'ask mode permissionRequest'
  );
  assert.equal(askPermReq.autoEligible, true, 'Safe workspace edit must have autoEligible: true');
  const askPermId = askPermReq.permId ?? askPermReq.id;
  assert.ok(askPermId, 'permissionRequest must include permId or id');

  const updatesBeforeSwitch = harness.configUpdates.length;
  cursor = postedMessages.length;
  sendFromWebview({ type: 'switchToAutoSession', permId: askPermId, optionId: 'allow_once' });
  await waitForMessageSince(
    postedMessages,
    cursor,
    (m) => m.type === 'permissionMode' && m.mode === 'auto',
    3000,
    'permissionMode auto after switchToAutoSession'
  );
  await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'turnEnd after switchToAutoSession');
  assert.equal(
    harness.configUpdates.length,
    updatesBeforeSwitch,
    'switchToAutoSession must NOT call global cfg.update()'
  );

  // 3b. UI setPermissionMode persists to ConfigurationTarget.Global
  cursor = postedMessages.length;
  sendFromWebview({ type: 'setPermissionMode', mode: 'auto' });
  await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'permissionMode' && m.mode === 'auto', 3000, 'setPermissionMode');
  assert.ok(
    harness.configUpdates.some(
      (u) => u.key.includes('permissionMode') && u.value === 'auto' && u.target === harness.mockVscode.ConfigurationTarget.Global
    ),
    'setPermissionMode must persist to ConfigurationTarget.Global'
  );

  // 3c. In 'auto' mode, safe edit auto-approves silently; execute prompts with autoEligible: false
  cursor = postedMessages.length;
  sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_AUTO_PERM_TEST' });
  const { msg: execPermReq } = await waitForMessageSince(
    postedMessages,
    cursor,
    (m) => m.type === 'permissionRequest',
    4000,
    'execute permissionRequest in auto mode'
  );
  assert.equal(execPermReq.autoEligible, false, 'execute permissionRequest must have autoEligible: false');

  const permReqsInAutoTurn = postedMessages.slice(cursor).filter((m) => m.type === 'permissionRequest');
  assert.equal(permReqsInAutoTurn.length, 1, 'Safe edit must be auto-approved without posting permissionRequest');

  const agentLog = agent.readLog();
  const autoEditResult = agentLog.find((e) => e.event === 'perm_result' && e.toolCallId === 'tc-auto-edit');
  assert.ok(autoEditResult, 'Agent must receive response for auto-approved edit');
  assert.equal(autoEditResult.result?.outcome?.optionId, 'allow_once');

  sendFromWebview({ type: 'cancel' });
  await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'turnEnd after cancel');
});

// ---------------------------------------------------------------------------
// AC-3: Pre-turn snapshots (onBeforeWriteTextFile), Diff & Undo
// ---------------------------------------------------------------------------
test('[AC-3] Pre-turn snapshot captures first write only, emits turnChanges, opens vscode.diff via kucode-acp-snapshot, and undoes modified/created files while rejecting escapes', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-ux-ac3-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const notesPath = path.join(workspace, 'notes.txt');
  const createdPath = path.join(workspace, 'created.txt');
  const swapPath = path.join(workspace, 'swap.txt');
  const outsidePath = path.join(outside, 'outside.txt');
  fs.writeFileSync(notesPath, 'ORIGINAL_LINE_1\n', 'utf8');
  fs.writeFileSync(swapPath, 'SWAP_ORIG\n', 'utf8');
  fs.writeFileSync(outsidePath, 'OUTSIDE_KEEP\n', 'utf8');

  const agent = createMockAcpAgent(tmp, { name: 'ac3-agent.cjs', agentLabel: 'AC3Agent' });
  t.after(() => agent.killTracked());

  const harness = createMockVscode({
    workspaceRoot: workspace,
    agents: {
      antigravity: { label: 'AC3 Mock', command: process.execPath, args: [agent.scriptPath], env: {} },
    },
  });

  const { ext, clientMod } = loadToolsModules(harness.mockVscode);
  ext.activate({ subscriptions: [] });
  t.after(async () => { await ext.deactivate(); });

  const snapshotProvider = harness.snapshotProviders.get('kucode-acp-snapshot');
  assert.ok(snapshotProvider, 'extension.js must register TextDocumentContentProvider for kucode-acp-snapshot');
  assert.equal(typeof snapshotProvider.provideTextDocumentContent, 'function');

  // Verify AcpSessionClient invokes onBeforeWriteTextFile strictly BEFORE writing on disk
  {
    const probeFile = path.join(workspace, 'before-hook.txt');
    fs.writeFileSync(probeFile, 'BEFORE_DISK\n', 'utf8');
    let observedDiskDuringHook = null;
    const directClient = new clientMod.AcpSessionClient({
      command: process.execPath,
      args: [agent.scriptPath],
      workspaceRoot: workspace,
      onBeforeWriteTextFile: async (absPath) => {
        observedDiskDuringHook = fs.readFileSync(absPath, 'utf8');
      },
    });
    if (typeof directClient._handleWriteTextFile === 'function') {
      await directClient._handleWriteTextFile({
        sessionId: 's1',
        path: probeFile,
        content: 'AFTER_DISK\n',
      });
      assert.equal(observedDiskDuringHook, 'BEFORE_DISK\n', 'onBeforeWriteTextFile must run before disk write');
      assert.equal(fs.readFileSync(probeFile, 'utf8'), 'AFTER_DISK\n');
    }
  }

  const provider = harness.getWebviewProvider();
  const { postedMessages, sendFromWebview } = attachWebview(provider);
  sendFromWebview({ type: 'ready' });
  await waitForMessageSince(postedMessages, 0, (m) => m.type === 'bootstrap', 3000, 'bootstrap');

  sendFromWebview({ type: 'connect' });
  await waitForMessageSince(postedMessages, 0, (m) => m.type === 'status' && m.state === 'connected', 4000, 'connected');

  // Turn modifying notes.txt twice and creating created.txt
  let cursor = postedMessages.length;
  sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_WRITE_DIFF_UNDO' });
  await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'turnEnd');
  const { msg: changesMsg } = await waitForMessageSince(
    postedMessages,
    cursor,
    (m) => m.type === 'turnChanges',
    3000,
    'turnChanges'
  );

  assert.equal(fs.readFileSync(notesPath, 'utf8'), 'SECOND_EDIT\n');
  assert.equal(fs.readFileSync(createdPath, 'utf8'), 'BRAND_NEW_CONTENT\n');
  assert.ok(changesMsg.turnId, 'turnChanges must include turnId');
  assert.ok(Array.isArray(changesMsg.files) && changesMsg.files.length >= 2);
  const changedPaths = changesMsg.files.map((f) => f.path || f.relPath || '');
  assert.ok(changedPaths.some((p) => p.endsWith('notes.txt')));
  assert.ok(changedPaths.some((p) => p.endsWith('created.txt')));

  // openTurnDiff uses vscode.diff with kucode-acp-snapshot containing ORIGINAL_LINE_1 (first write snapshot)
  const notesEntry = changesMsg.files.find((f) => (f.path || f.relPath || '').endsWith('notes.txt'));
  const cmdCountBeforeDiff = harness.executedCommands.length;
  await sendFromWebview({ type: 'openTurnDiff', turnId: changesMsg.turnId, path: notesEntry.path || notesEntry.relPath || 'notes.txt' });
  await waitForCondition(
    () => harness.executedCommands.slice(cmdCountBeforeDiff).some((c) => c.cmd === 'vscode.diff'),
    3000,
    'vscode.diff command'
  );
  const diffCall = harness.executedCommands.slice(cmdCountBeforeDiff).find((c) => c.cmd === 'vscode.diff');
  const leftUri = diffCall.args[0];
  assert.equal(leftUri.scheme, 'kucode-acp-snapshot', 'Diff left URI must use kucode-acp-snapshot scheme');
  const snapshotText = await snapshotProvider.provideTextDocumentContent(leftUri);
  assert.equal(snapshotText, 'ORIGINAL_LINE_1\n', 'Snapshot must capture original pre-turn content on first write only');

  // openTurnDiff rejects workspace escape
  const cmdCountBeforeEscape = harness.executedCommands.length;
  await sendFromWebview({ type: 'openTurnDiff', turnId: changesMsg.turnId, path: '../outside/outside.txt' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(
    harness.executedCommands.slice(cmdCountBeforeEscape).some((c) => c.cmd === 'vscode.diff'),
    false,
    'openTurnDiff must reject workspace escape paths'
  );

  // undoTurnChanges restores notes.txt, unlinks created.txt, posts turnChanges with undone: true
  cursor = postedMessages.length;
  await sendFromWebview({ type: 'undoTurnChanges', turnId: changesMsg.turnId });
  const { msg: undoneMsg } = await waitForMessageSince(
    postedMessages,
    cursor,
    (m) => m.type === 'turnChanges' && m.undone === true,
    3000,
    'turnChanges undone: true'
  );
  assert.equal(undoneMsg.turnId, changesMsg.turnId);
  assert.equal(fs.readFileSync(notesPath, 'utf8'), 'ORIGINAL_LINE_1\n', 'Modified file must be restored to pre-turn content');
  assert.equal(fs.existsSync(createdPath), false, 'Newly created file must be unlinked on undo');

  // undoTurnChanges refuses symlink escape
  cursor = postedMessages.length;
  sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_WRITE_SINGLE:swap.txt:SWAP_MODIFIED' });
  await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'turnEnd swap');
  const { msg: swapChanges } = await waitForMessageSince(
    postedMessages,
    cursor,
    (m) => m.type === 'turnChanges',
    3000,
    'turnChanges swap'
  );
  fs.unlinkSync(swapPath);
  fs.symlinkSync(outsidePath, swapPath);
  await sendFromWebview({ type: 'undoTurnChanges', turnId: swapChanges.turnId });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(
    fs.readFileSync(outsidePath, 'utf8'),
    'OUTSIDE_KEEP\n',
    'undoTurnChanges MUST refuse symlink escape and leave outside target untouched'
  );
});

// ---------------------------------------------------------------------------
// AC-4: Implicit editor/selection context, + Context, # mentions & Ctrl+. CodeAction
// ---------------------------------------------------------------------------
test('[AC-4] Implicit context confinement/toggle, open tabs without inflating attachment_count, + Context QuickPick, and Ctrl+. CodeActionProvider', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-ux-ac4-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const mainFile = path.join(workspace, 'src', 'main.js');
  const helperFile = path.join(workspace, 'src', 'helper.js');
  const secretFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(mainFile, 'line1\nconst target = 42;\nreturn target;\n', 'utf8');
  fs.writeFileSync(helperFile, 'export const helper = true;\n', 'utf8');
  fs.writeFileSync(secretFile, 'TOP_SECRET_OUTSIDE_CONTENT\n', 'utf8');

  const agent = createMockAcpAgent(tmp, { name: 'ac4-agent.cjs', agentLabel: 'AC4Agent' });
  t.after(() => agent.killTracked());

  const spans = [];
  await withLoopbackServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/span') {
        spans.push(JSON.parse(bodyStr));
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.end('ok');
      }
    });
  }, async (port) => {
    await withEnv({
      KUCODE_ADMIN_PORT: String(port),
      KUCODE_ADMIN_TOKEN: 'oracle-ac4-token',
    }, async () => {
      const harness = createMockVscode({
        workspaceRoot: workspace,
        agents: {
          antigravity: { label: 'AC4 Mock', command: process.execPath, args: [agent.scriptPath], env: {} },
        },
        findFilesHandler: async () => [
          { scheme: 'file', fsPath: helperFile, path: helperFile, toString: () => `file://${helperFile}` },
        ],
        quickPickHandler: async (items) => {
          if (!Array.isArray(items) || items.length === 0) return undefined;
          return items[0];
        },
      });

      const { Uri, Selection, Range, Diagnostic, DiagnosticSeverity, TabInputText } = harness.mockVscode;
      const makeEditor = (filePath, text, selStartLine = 1, selEndLine = 2) => ({
        document: {
          uri: Uri.file(filePath),
          fileName: filePath,
          languageId: 'javascript',
          lineCount: text.split('\n').length,
          getText(r) {
            if (!r) return text;
            return text.split('\n').slice(r.start.line, r.end.line + 1).join('\n');
          },
        },
        selection: new Selection(selStartLine, 0, selEndLine, 14),
      });

      const mainEditor = makeEditor(mainFile, fs.readFileSync(mainFile, 'utf8'), 1, 2);
      const outsideEditor = makeEditor(secretFile, fs.readFileSync(secretFile, 'utf8'), 0, 0);
      harness.mockVscode.window.activeTextEditor = mainEditor;
      harness.mockVscode.window.tabGroups = {
        all: [{
          tabs: [
            { input: new TabInputText(Uri.file(mainFile)) },
            { input: new TabInputText(Uri.file(helperFile)) },
            { input: new TabInputText(Uri.file(secretFile)) },
          ],
        }],
      };
      const sampleDiag = new Diagnostic(new Range(1, 6, 1, 12), "Unused symbol 'target'", DiagnosticSeverity.Warning);
      harness.setDiagnostics([[Uri.file(mainFile), [sampleDiag]]]);

      const { ext } = loadToolsModules(harness.mockVscode);
      ext.activate({ subscriptions: [] });
      t.after(async () => { await ext.deactivate(); });

      const provider = harness.getWebviewProvider();
      const { postedMessages, sendFromWebview } = attachWebview(provider);
      sendFromWebview({ type: 'ready' });
      await waitForMessageSince(postedMessages, 0, (m) => m.type === 'bootstrap', 3000, 'bootstrap');

      // 1. pushImplicitContext posts workspace relPath & line range
      let cursor = postedMessages.length;
      provider.pushImplicitContext();
      const { msg: ctxInside } = await waitForMessageSince(
        postedMessages,
        cursor,
        (m) => m.type === 'implicitContext',
        2000,
        'implicitContext inside workspace'
      );
      assert.equal(ctxInside.enabled, true);
      assert.ok(ctxInside.context, 'implicitContext.context must be populated inside workspace');
      assert.match(JSON.stringify(ctxInside.context), /src[\\/]main\.js/);

      // 2. Active editor outside workspace MUST be suppressed / nulled
      cursor = postedMessages.length;
      harness.mockVscode.window.activeTextEditor = outsideEditor;
      for (const fn of harness.activeEditorListeners) fn(outsideEditor);
      provider.pushImplicitContext();
      const { msg: ctxOutside } = await waitForMessageSince(
        postedMessages,
        cursor,
        (m) => m.type === 'implicitContext',
        2000,
        'implicitContext outside workspace'
      );
      assert.equal(ctxOutside.context, null, 'Outside-workspace active editor must be suppressed to null');
      assert.equal(JSON.stringify(ctxOutside).includes('secret.txt'), false);

      // Restore workspace editor
      harness.mockVscode.window.activeTextEditor = mainEditor;
      provider.pushImplicitContext();

      // 3. Connect & send prompt with implicitContextEnabled: true and 0 explicit attachments
      sendFromWebview({ type: 'connect' });
      await waitForMessageSince(postedMessages, 0, (m) => m.type === 'status' && m.state === 'connected', 4000, 'connected');

      cursor = postedMessages.length;
      sendFromWebview({ type: 'sendPrompt', text: 'Explain this selection' });
      await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'turnEnd implicit');

      const promptCalls = agent.readLog().filter((e) => e.method === 'session/prompt');
      assert.ok(promptCalls.length >= 1);
      const sentBlocksText = (promptCalls[0].params.prompt || []).map((b) => b.text || '').join('\n');
      assert.match(sentBlocksText, /<editor_context>/, 'Prompt must include <editor_context> when implicit context is enabled');
      assert.match(sentBlocksText, /src[\\/]main\.js/);
      assert.match(sentBlocksText, /src[\\/]helper\.js/, 'Prompt must include workspace-confined open tab relative paths');
      assert.equal(sentBlocksText.includes('TOP_SECRET_OUTSIDE_CONTENT'), false, 'Outside files must never be included');
      assert.equal(sentBlocksText.includes('secret.txt'), false, 'Outside tab path must never be included');

      const turnSpan = await waitForCondition(
        () => spans.find((s) => s.name === 'acp.turn'),
        3000,
        'acp.turn span'
      );
      assert.equal(
        turnSpan.attributes['kucode.acp.attachment_count'],
        0,
        'kucode.acp.attachment_count must remain 0 when only implicit context is included'
      );

      // 4. toggleImplicitContext disables <editor_context>
      cursor = postedMessages.length;
      sendFromWebview({ type: 'toggleImplicitContext', enabled: false });
      const { msg: toggledOff } = await waitForMessageSince(
        postedMessages,
        cursor,
        (m) => m.type === 'implicitContext' && m.enabled === false,
        2000,
        'implicitContext disabled'
      );
      assert.equal(toggledOff.enabled, false);

      cursor = postedMessages.length;
      sendFromWebview({ type: 'sendPrompt', text: 'Plain question without implicit context' });
      await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'turnEnd without implicit');
      const promptCallsAfter = agent.readLog().filter((e) => e.method === 'session/prompt');
      const secondSentText = (promptCallsAfter[1].params.prompt || []).map((b) => b.text || '').join('\n');
      assert.equal(secondSentText.includes('<editor_context>'), false, 'Disabled implicit context must omit <editor_context>');

      // 5. pickContext for problems / tabs / file / selection adds explicit attachments
      for (const kind of ['problems', 'tabs', 'file', 'selection']) {
        const beforeAttachments = postedMessages.filter((m) => m.type === 'attachments').pop();
        const prevCount = beforeAttachments ? (beforeAttachments.attachments || beforeAttachments.items || []).length : 0;
        cursor = postedMessages.length;
        await sendFromWebview({ type: 'pickContext', kind });
        const { msg: attMsg } = await waitForMessageSince(
          postedMessages,
          cursor,
          (m) => m.type === 'attachments',
          2000,
          `attachments after pickContext(${kind})`
        );
        const list = attMsg.attachments || attMsg.items || [];
        assert.ok(list.length > prevCount, `pickContext(${kind}) must append an explicit attachment`);
      }

      // 6. CodeActionProvider & kucode.askAcpFixDiagnostics
      assert.ok(harness.codeActionProviders.length >= 1, 'extension.js must register a CodeActionProvider');
      const caProvider = harness.codeActionProviders[0].provider;
      const fixActions = await caProvider.provideCodeActions(
        mainEditor.document,
        new Range(1, 0, 2, 10),
        { diagnostics: [sampleDiag] }
      );
      assert.ok(Array.isArray(fixActions) && fixActions.length >= 1);
      assert.ok(
        fixActions.some((a) => a.command && a.command.command === 'kucode.askAcpFixDiagnostics'),
        'CodeActionProvider must provide QuickFix invoking kucode.askAcpFixDiagnostics'
      );

      const consultActions = await caProvider.provideCodeActions(
        mainEditor.document,
        new Range(1, 0, 2, 10),
        { diagnostics: [] }
      );
      assert.ok(
        Array.isArray(consultActions) && consultActions.length >= 1,
        'CodeActionProvider must provide a selection consult action when range is non-empty'
      );

      const fixHandler = harness.registeredCommands.get('kucode.askAcpFixDiagnostics');
      assert.equal(typeof fixHandler, 'function');
      const msgCountBeforeFix = postedMessages.length;
      await fixHandler(Uri.file(mainFile), new Range(1, 0, 2, 10), [sampleDiag]);
      await waitForCondition(
        () => postedMessages.length > msgCountBeforeFix,
        2000,
        'kucode.askAcpFixDiagnostics webview activity'
      );
    });
  });
});

// ---------------------------------------------------------------------------
// AC-5: Session History, Reopen & Auto-Restore (Hybrid ACP session/load + AcpSessionStore)
// ---------------------------------------------------------------------------
test('[AC-5] AcpSessionStore redacts/recovers atomically and hybrid session/load + local_handoff + ready auto-restore work E2E', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-ux-ac5-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });

  const agentA = createMockAcpAgent(tmp, { name: 'ac5-agent-a.cjs', agentLabel: 'AgentA', supportsLoad: true, supportsList: true });
  const agentB = createMockAcpAgent(tmp, { name: 'ac5-agent-b.cjs', agentLabel: 'AgentB', supportsLoad: false, supportsList: false });
  t.after(() => {
    agentA.killTracked();
    agentB.killTracked();
  });

  const harness = createMockVscode({
    workspaceRoot: workspace,
    defaultAgent: 'agentA',
    agents: {
      agentA: { label: 'Agent A (Load)', command: process.execPath, args: [agentA.scriptPath], env: {} },
      agentB: { label: 'Agent B (Handoff)', command: process.execPath, args: [agentB.scriptPath], env: {} },
    },
  });

  const { webviewMod, clientMod } = loadToolsModules(harness.mockVscode);
  const { AcpSessionStore, AcpChatViewProvider, redactSensitiveText } = webviewMod;
  assert.equal(typeof AcpSessionStore, 'function', 'acp-webview.js must export AcpSessionStore');
  assert.equal(typeof redactSensitiveText, 'function', 'acp-webview.js must export redactSensitiveText');

  // 1. AcpSessionStore atomic persistence, secret redaction, MAX_SESSIONS cap, crash recovery, corrupt JSON
  const storePath = path.join(tmp, 'sessions-unit.json');
  const ghpSecret = 'ghp_' + '1234567890abcdefghijklmnop1234';
  const skSecret = 'sk-' + 'proj-abcdefghijklmnopqrstuvwxyz123456';
  const bearerSecret = 'Bearer ' + 'acp_unit_secret_9876543210';

  const store = new AcpSessionStore({ storageFilePath: storePath, workspaceRoot: workspace });
  await store.upsertSession({
    localId: 'sess-secret-1',
    agentId: 'agentA',
    workspaceRoot: workspace,
    title: `Debug ${ghpSecret}`,
    updatedAt: 1000,
    turns: [{
      id: 't1',
      userText: `Use ${skSecret}`,
      assistantText: `Got ${bearerSecret}`,
      thoughtText: `Thinking about ${ghpSecret}`,
      error: `Failed ${skSecret}`,
      status: 'streaming',
    }],
  });
  for (let i = 0; i < 34; i++) {
    await store.upsertSession({
      localId: `sess-cap-${i}`,
      agentId: 'agentA',
      workspaceRoot: workspace,
      title: `Session ${i}`,
      updatedAt: 2000 + i,
      turns: [{ id: `t-${i}`, userText: `u${i}`, assistantText: `a${i}`, status: 'completed' }],
    });
  }
  await store.flush();

  const rawDisk = fs.readFileSync(storePath, 'utf8');
  assert.equal(rawDisk.includes(ghpSecret), false, 'ghp_ secret must NOT be stored raw on disk');
  assert.equal(rawDisk.includes(skSecret), false, 'sk- secret must NOT be stored raw on disk');
  assert.equal(rawDisk.includes('acp_unit_secret_9876543210'), false, 'Bearer secret must NOT be stored raw on disk');
  const leftoverTmps = fs.readdirSync(tmp).filter((f) => f.includes('.tmp.'));
  assert.deepEqual(leftoverTmps, [], 'Atomic store flush must not leave .tmp files');

  assert.ok(store.listSessions().length <= 30, 'AcpSessionStore must enforce MAX_SESSIONS <= 30');

  // Crash recovery on reload: streaming -> interrupted
  const crashPath = path.join(tmp, 'sessions-crash.json');
  const crashStore1 = new AcpSessionStore({ storageFilePath: crashPath, workspaceRoot: workspace });
  await crashStore1.upsertSession({
    localId: 'sess-crash',
    agentId: 'agentA',
    workspaceRoot: workspace,
    title: 'Crash Test',
    updatedAt: 5000,
    turns: [{ id: 't-crash', userText: 'hi', assistantText: 'partial', status: 'streaming' }],
  });
  await crashStore1.flush();

  const crashStore2 = new AcpSessionStore({ storageFilePath: crashPath, workspaceRoot: workspace });
  const recovered = crashStore2.getSession('sess-crash');
  assert.ok(recovered);
  assert.equal(recovered.turns[0].status, 'interrupted', 'Streaming turn must recover as interrupted on reload');

  const handoff = crashStore2.buildHandoffContext(recovered, 6);
  assert.match(handoff, /hi/);
  assert.match(handoff, /partial/);

  await crashStore2.deleteSession('sess-crash');
  assert.equal(crashStore2.getSession('sess-crash'), null);

  // Corrupt JSON resilience
  const corruptPath = path.join(tmp, 'sessions-corrupt.json');
  fs.writeFileSync(corruptPath, '{not valid json!!!', 'utf8');
  const corruptStore = new AcpSessionStore({ storageFilePath: corruptPath, workspaceRoot: workspace });
  assert.deepEqual(corruptStore.listSessions(), []);

  // 2. AcpSessionClient capability-gating unit assertions
  const capClientFalse = new clientMod.AcpSessionClient({
    command: process.execPath,
    args: [agentB.scriptPath],
    workspaceRoot: workspace,
  });
  assert.equal(capClientFalse.supportsLoadSession(), false);
  assert.equal(capClientFalse.supportsListSessions(), false);
  await assert.rejects(() => capClientFalse.loadSession('s1'), (e) => e && e.code === 'UNSUPPORTED_CAPABILITY');
  await assert.rejects(() => capClientFalse.listSessions(), (e) => e && e.code === 'UNSUPPORTED_CAPABILITY');

  // 3. E2E AcpChatViewProvider with storageFilePath: native session/load + agent switch + local_handoff + auto-restore
  const e2eStorePath = path.join(tmp, 'e2e-sessions.json');
  const provider1 = new AcpChatViewProvider({
    extensionVersion: '0.10.2',
    storageFilePath: e2eStorePath,
  });
  t.after(async () => {
    if (typeof provider1.dispose === 'function') await provider1.dispose();
  });

  const ui1 = attachWebview(provider1);
  ui1.sendFromWebview({ type: 'ready' });
  await waitForMessageSince(ui1.postedMessages, 0, (m) => m.type === 'bootstrap', 3000, 'bootstrap 1');

  // Connect Agent A and send turn 1
  ui1.sendFromWebview({ type: 'connect' });
  await waitForMessageSince(ui1.postedMessages, 0, (m) => m.type === 'status' && m.state === 'connected', 4000, 'AgentA connected');

  let cursor = ui1.postedMessages.length;
  ui1.sendFromWebview({ type: 'sendPrompt', text: 'First turn on Agent A' });
  await waitForMessageSince(ui1.postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'AgentA turnEnd');

  const agentANewCall = agentA.readLog().find((e) => e.method === 'session/new');
  assert.ok(agentANewCall, 'AgentA must have created a session');

  // Switch to Agent B and send turn containing a secret
  cursor = ui1.postedMessages.length;
  ui1.sendFromWebview({ type: 'setAgent', agentId: 'agentB' });
  await waitForMessageSince(ui1.postedMessages, cursor, (m) => m.type === 'status' && m.state === 'connected', 4000, 'AgentB connected');

  cursor = ui1.postedMessages.length;
  const handoffSecret = 'ghp_' + '9988776655aabbccddeeff0011223344';
  ui1.sendFromWebview({ type: 'sendPrompt', text: `Agent B turn with ${handoffSecret}` });
  await waitForMessageSince(ui1.postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'AgentB turnEnd');

  // Query historyList
  cursor = ui1.postedMessages.length;
  ui1.sendFromWebview({ type: 'listHistory' });
  const { msg: histMsg } = await waitForMessageSince(ui1.postedMessages, cursor, (m) => m.type === 'historyList', 3000, 'historyList');
  assert.ok(Array.isArray(histMsg.items) && histMsg.items.length >= 2, 'History must contain both sessions');
  const histA = histMsg.items.find((it) => it.agentId === 'agentA');
  const histB = histMsg.items.find((it) => it.agentId === 'agentB');
  assert.ok(histA && histA.localId);
  assert.ok(histB && histB.localId);

  // Reopen Agent A's session while currently on Agent B -> auto-switches to Agent A and uses native session/load
  cursor = ui1.postedMessages.length;
  ui1.sendFromWebview({ type: 'reopenSession', localId: histA.localId });
  const { msg: restoredA } = await waitForMessageSince(
    ui1.postedMessages,
    cursor,
    (m) => m.type === 'sessionRestored',
    4000,
    'sessionRestored native'
  );
  assert.equal(restoredA.mode, 'native', 'Reopening Agent A session must use native session/load');
  const agentALoadCalls = agentA.readLog().filter((e) => e.method === 'session/load');
  assert.ok(agentALoadCalls.length >= 1, 'Agent A must receive session/load');

  // Reopen Agent B's session (loadSession: false) -> local_handoff + one-shot redacted handoff on next prompt
  cursor = ui1.postedMessages.length;
  ui1.sendFromWebview({ type: 'reopenSession', localId: histB.localId });
  const { msg: restoredB } = await waitForMessageSince(
    ui1.postedMessages,
    cursor,
    (m) => m.type === 'sessionRestored',
    4000,
    'sessionRestored local_handoff'
  );
  assert.equal(restoredB.mode, 'local_handoff', 'Reopening Agent B session must fall back to local_handoff');
  assert.equal(
    agentB.readLog().some((e) => e.method === 'session/load'),
    false,
    'Agent B must NOT be sent session/load when loadSession is false'
  );

  cursor = ui1.postedMessages.length;
  ui1.sendFromWebview({ type: 'sendPrompt', text: 'Followup one' });
  await waitForMessageSince(ui1.postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'Followup one turnEnd');

  cursor = ui1.postedMessages.length;
  ui1.sendFromWebview({ type: 'sendPrompt', text: 'Followup two' });
  await waitForMessageSince(ui1.postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'Followup two turnEnd');

  const agentBPrompts = agentB.readLog().filter((e) => e.method === 'session/prompt');
  const promptFollowup1 = (agentBPrompts[agentBPrompts.length - 2].params.prompt || []).map((b) => b.text || '').join('\n');
  const promptFollowup2 = (agentBPrompts[agentBPrompts.length - 1].params.prompt || []).map((b) => b.text || '').join('\n');
  assert.match(promptFollowup1, /\[Previous conversation context\]/, 'First prompt after local_handoff must inject handoff context');
  assert.equal(promptFollowup1.includes(handoffSecret), false, 'Handoff context must redact secrets');
  assert.equal(promptFollowup2.includes('[Previous conversation context]'), false, 'Handoff context must be injected once only');

  if (typeof provider1.dispose === 'function') await provider1.dispose();

  // 4. Auto-restore last active session on webview ready
  const provider2 = new AcpChatViewProvider({
    extensionVersion: '0.10.2',
    storageFilePath: e2eStorePath,
  });
  t.after(async () => {
    if (typeof provider2.dispose === 'function') await provider2.dispose();
  });
  const ui2 = attachWebview(provider2);
  ui2.sendFromWebview({ type: 'ready' });
  const { msg: boot2 } = await waitForMessageSince(ui2.postedMessages, 0, (m) => m.type === 'bootstrap', 3000, 'bootstrap 2');
  assert.ok(boot2.restoredSession, 'bootstrap.restoredSession must auto-restore the last active session on ready');
  assert.ok(boot2.historyCount >= 2, 'bootstrap.historyCount must reflect stored sessions');
});

// ---------------------------------------------------------------------------
// AC-6: Minimal Copilot-like Webview HTML/CSS/JS UI, Prompt Queue & insertCode
// ---------------------------------------------------------------------------
test('[AC-6] Webview HTML preserves CSP nonce, #000000 theme, valid inline JS, minimal UI hooks, prompt queue auto-drain/cancel, and insertCode', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-ux-ac6-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const editFile = path.join(workspace, 'editor.js');
  fs.writeFileSync(editFile, 'const x = 1;\n', 'utf8');

  const agent = createMockAcpAgent(tmp, { name: 'ac6-agent.cjs', agentLabel: 'AC6Agent' });
  t.after(() => agent.killTracked());

  const insertedEdits = [];
  const harness = createMockVscode({
    workspaceRoot: workspace,
    agents: {
      antigravity: { label: 'AC6 Mock', command: process.execPath, args: [agent.scriptPath], env: {} },
    },
  });
  const { Uri, Selection, Position } = harness.mockVscode;
  harness.mockVscode.window.activeTextEditor = {
    document: {
      uri: Uri.file(editFile),
      fileName: editFile,
      languageId: 'javascript',
      lineCount: 1,
      getText: () => 'const x = 1;\n',
    },
    selection: new Selection(0, 6, 0, 6),
    async edit(callback) {
      const builder = {
        insert(pos, text) { insertedEdits.push({ op: 'insert', pos, text }); },
        replace(range, text) { insertedEdits.push({ op: 'replace', range, text }); },
      };
      callback(builder);
      return true;
    },
  };

  const { ext } = loadToolsModules(harness.mockVscode);
  ext.activate({ subscriptions: [] });
  t.after(async () => { await ext.deactivate(); });

  const provider = harness.getWebviewProvider();
  const { webviewView, postedMessages, sendFromWebview } = attachWebview(provider);
  const html = webviewView.webview.html;

  // 1. HTML / CSP / CSS / single valid inline <script> invariants
  const cspMatch = html.match(/script-src\s+'nonce-([^']+)'/);
  assert.ok(cspMatch, 'Webview HTML must contain strict CSP script-src nonce');
  const nonce = cspMatch[1];
  assert.match(html, /--bg:\s*var\(--vscode-sideBar-background,\s*#000000\)/);

  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptTags.length, 1, 'Webview HTML must contain exactly one inline <script> tag');
  assert.ok(scriptTags[0][1].includes(`nonce="${nonce}"`), 'Inline <script> nonce must match CSP');
  const scriptSrc = scriptTags[0][2];
  assert.doesNotThrow(() => new Function(scriptSrc), 'Webview inline <script> must be syntactically valid JS');

  // Required IDs, controls & UX hooks
  assert.match(html, /id=["']agentSelect["']/);
  assert.match(html, /id=["']permSelect["']/);
  assert.match(html, /value=["']ask["']/);
  assert.match(html, /value=["']auto["']/);
  assert.match(html, /value=["']allowAll["']/);
  assert.match(html, /id=["']configBar["']/);
  assert.match(html, /(?:🕒|&#128338;|&#x1f552;|history)/i);
  assert.match(html, /(?:↻|&#8635;|&#x21bb;|reconnect)/i);
  assert.match(html, /(?:⚙|&#9881;|&#x2699;|setup|settings)/i);
  assert.match(html, /Latest/i);
  assert.match(html, /Thinking/i);
  assert.match(html, /#file/);
  assert.match(html, /#problems/);
  assert.match(scriptSrc, /insertCode/);
  assert.match(scriptSrc, /openTurnDiff/);
  assert.match(scriptSrc, /undoTurnChanges/);
  assert.match(scriptSrc, /ArrowUp/);
  assert.match(scriptSrc, /toggleImplicitContext/);
  assert.match(scriptSrc, /turnChanges/);
  assert.match(scriptSrc, /createElement/);

  // 2. E2E Prompt Queue: enqueue during active turn, auto-drain on turnEnd, clear on cancel
  sendFromWebview({ type: 'ready' });
  await waitForMessageSince(postedMessages, 0, (m) => m.type === 'bootstrap', 3000, 'bootstrap');
  sendFromWebview({ type: 'connect' });
  await waitForMessageSince(postedMessages, 0, (m) => m.type === 'status' && m.state === 'connected', 4000, 'connected');

  let cursor = postedMessages.length;
  sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_SLOW_TURN first' });
  await new Promise((r) => setTimeout(r, 40));
  sendFromWebview({ type: 'sendPrompt', text: 'QUEUED_SECOND' });
  sendFromWebview({ type: 'sendPrompt', text: 'QUEUED_THIRD' });

  const { msg: queuedMsg } = await waitForMessageSince(
    postedMessages,
    cursor,
    (m) => m.type === 'queue' && Array.isArray(m.items) && m.items.length >= 2,
    2000,
    'queue populated with 2 items'
  );
  assert.ok(queuedMsg.items.some((it) => String(it.text || '').includes('QUEUED_SECOND')));
  assert.ok(queuedMsg.items.some((it) => String(it.text || '').includes('QUEUED_THIRD')));

  // Wait for auto-drain of both queued prompts
  await waitForCondition(() => {
    const prompts = agent.readLog().filter((e) => e.method === 'session/prompt');
    const texts = prompts.map((p) => (p.params.prompt || []).map((b) => b.text || '').join('\n'));
    return texts.some((x) => x.includes('QUEUED_SECOND')) && texts.some((x) => x.includes('QUEUED_THIRD'));
  }, 6000, 'auto-drain of queued prompts');

  await waitForMessageSince(
    postedMessages,
    cursor,
    (m) => m.type === 'queue' && Array.isArray(m.items) && m.items.length === 0,
    3000,
    'queue drained to empty'
  );

  // Cancel clears queue without executing cancelled queued items
  cursor = postedMessages.length;
  sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_SLOW_TURN to_cancel' });
  await new Promise((r) => setTimeout(r, 40));
  sendFromWebview({ type: 'sendPrompt', text: 'MUST_NOT_RUN_AFTER_CANCEL' });
  await waitForMessageSince(
    postedMessages,
    cursor,
    (m) => m.type === 'queue' && Array.isArray(m.items) && m.items.length === 1,
    2000,
    'queued item before cancel'
  );
  sendFromWebview({ type: 'cancel' });
  await waitForMessageSince(
    postedMessages,
    cursor,
    (m) => m.type === 'queue' && Array.isArray(m.items) && m.items.length === 0,
    3000,
    'queue cleared by cancel'
  );
  await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'turnEnd', 4000, 'turnEnd after cancel');
  await new Promise((r) => setTimeout(r, 120));
  const allPrompts = agent.readLog().filter((e) => e.method === 'session/prompt');
  assert.equal(
    allPrompts.some((p) => JSON.stringify(p).includes('MUST_NOT_RUN_AFTER_CANCEL')),
    false,
    'Cancelled queued prompt must NEVER be sent to agent'
  );

  // 3. insertCode edits active editor at cursor
  await sendFromWebview({ type: 'insertCode', text: 'insertedAtCursor()' });
  await waitForCondition(() => insertedEdits.length >= 1, 2000, 'activeTextEditor.edit invocation');
  assert.ok(insertedEdits.some((e) => e.text === 'insertedAtCursor()'));
  assert.ok(Position);
});

// ---------------------------------------------------------------------------
// AC-7: Release version parity (>= 0.10.2, versionCode >= 13)
// ---------------------------------------------------------------------------
test('[AC-7] Release metadata maintains >= 0.10.2 (versionCode >= 13) with exact cross-file parity across build.gradle.kts, PosixRuntimeConfig.kt, and kucode-tools', () => {
  const buildGradle = fs.readFileSync(BUILD_GRADLE_PATH, 'utf8');
  const vcMatch = buildGradle.match(/\bversionCode\s*=\s*(\d+)\b/);
  assert.ok(vcMatch, 'build.gradle.kts must define integer versionCode');
  const versionCode = Number(vcMatch[1]);
  assert.ok(versionCode >= 13, `build.gradle.kts versionCode must be >= 13, got ${versionCode}`);

  const vnMatch = buildGradle.match(/\bversionName\s*=\s*"(\d+)\.(\d+)\.(\d+)"/);
  assert.ok(vnMatch, 'build.gradle.kts must define semver versionName = "X.Y.Z"');
  const major = Number(vnMatch[1]);
  const minor = Number(vnMatch[2]);
  const patch = Number(vnMatch[3]);
  const versionName = `${major}.${minor}.${patch}`;
  const isAtLeast0102 =
    major > 0 || (major === 0 && (minor > 10 || (minor === 10 && patch >= 2)));
  assert.ok(isAtLeast0102, `build.gradle.kts versionName must be >= 0.10.2, got ${versionName}`);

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
