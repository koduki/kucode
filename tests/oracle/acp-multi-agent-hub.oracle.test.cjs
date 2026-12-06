'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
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
const VSCODE_EXT_ASSET_PATH = path.join(
  REPO_ROOT,
  'android/app/src/main/java/dev/koduki/kucode/VsCodeExtensionAsset.kt'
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

async function waitForCondition(fn, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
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
  const seen = messages.slice(startIdx).map((m) => (m && m.type) || typeof m);
  throw new Error(`Timed out waiting for ${label}; seen from index ${startIdx}: ${JSON.stringify(seen)}`);
}

function createMockAcpAgent(dir, options = {}) {
  const name = options.name || 'mock-acp-hub-agent.cjs';
  const scriptPath = path.join(dir, name);
  const logPath = path.join(dir, `${name}.log.jsonl`);
  const pidPath = path.join(dir, `${name}.pids`);
  const agentLabel = options.agentLabel || 'OracleHubAgent';
  const supportsLoad = Boolean(options.supportsLoad);
  const supportsResumeMode = options.supportsResume || false; // false | true | 'bool' | 'cap'
  const supportsCloseMode = options.supportsClose || false; // false | true | 'bool' | 'cap'
  const failResumeError = options.failResumeError || null;
  const failLoadError = options.failLoadError || null;

  const script = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const LOG_PATH = ${JSON.stringify(logPath)};
const PID_PATH = ${JSON.stringify(pidPath)};
const AGENT_LABEL = ${JSON.stringify(agentLabel)};
const SUPPORTS_LOAD = ${JSON.stringify(supportsLoad)};
const SUPPORTS_RESUME_MODE = ${JSON.stringify(supportsResumeMode)};
const SUPPORTS_CLOSE_MODE = ${JSON.stringify(supportsCloseMode)};
const FAIL_RESUME_ERROR = ${JSON.stringify(failResumeError)};
const FAIL_LOAD_ERROR = ${JSON.stringify(failLoadError)};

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

function buildCapabilities() {
  const caps = { loadSession: SUPPORTS_LOAD };
  const sessionCaps = {};
  if (SUPPORTS_RESUME_MODE === true || SUPPORTS_RESUME_MODE === 'bool') {
    caps.resumeSession = true;
  }
  if (SUPPORTS_RESUME_MODE === true || SUPPORTS_RESUME_MODE === 'cap') {
    sessionCaps.resume = {};
  }
  if (SUPPORTS_CLOSE_MODE === true || SUPPORTS_CLOSE_MODE === 'bool') {
    caps.closeSession = true;
  }
  if (SUPPORTS_CLOSE_MODE === true || SUPPORTS_CLOSE_MODE === 'cap') {
    sessionCaps.close = {};
  }
  if (Object.keys(sessionCaps).length > 0) {
    caps.sessionCapabilities = sessionCaps;
  }
  return caps;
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

  record({ method: msg.method, params: msg.params || null, ts: Date.now() });

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: AGENT_LABEL, version: '1.0.0' },
        agentCapabilities: buildCapabilities(),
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
        configOptions: [],
      },
    });
    return;
  }

  if (msg.method === 'session/resume') {
    if (!SUPPORTS_RESUME_MODE) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'session/resume unsupported' } });
      return;
    }
    if (FAIL_RESUME_ERROR) {
      send({ jsonrpc: '2.0', id: msg.id, error: FAIL_RESUME_ERROR });
      return;
    }
    currentSessionId = String((msg.params && msg.params.sessionId) || currentSessionId);
    if (msg.params && msg.params.cwd) currentCwd = msg.params.cwd;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: currentSessionId, configOptions: [] } });
    return;
  }

  if (msg.method === 'session/load') {
    if (!SUPPORTS_LOAD) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'session/load unsupported' } });
      return;
    }
    if (FAIL_LOAD_ERROR) {
      send({ jsonrpc: '2.0', id: msg.id, error: FAIL_LOAD_ERROR });
      return;
    }
    currentSessionId = String((msg.params && msg.params.sessionId) || currentSessionId);
    if (msg.params && msg.params.cwd) currentCwd = msg.params.cwd;
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: currentSessionId, configOptions: [] } });
    return;
  }

  if (msg.method === 'session/close') {
    if (!SUPPORTS_CLOSE_MODE) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'session/close unsupported' } });
      return;
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { closed: true } });
    return;
  }

  if (msg.method === 'session/cancel') {
    cancelled = true;
    if (msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    cancelled = false;
    const text = ((msg.params && msg.params.prompt) || []).map((b) => b.text || '').join('\\n');

    // Deterministic wait gate: TRIGGER_WAIT_FILE:<absOrRelPath>
    const waitMatch = text.match(/TRIGGER_WAIT_FILE:([^\\s\\n]+)/);
    if (waitMatch) {
      const gateFile = path.isAbsolute(waitMatch[1]) ? waitMatch[1] : path.join(currentCwd, waitMatch[1]);
      // Optional write before waiting: TRIGGER_PREWRITE:<relPath>:<content>
      const preWrite = text.match(/TRIGGER_PREWRITE:([^:\\s]+):([^\\s\\n]+)/);
      if (preWrite) {
        const target = path.join(currentCwd, preWrite[1]);
        await callClient('fs/write_text_file', {
          sessionId: currentSessionId,
          path: target,
          content: preWrite[2] + '\\n',
        });
      }
      sendTextChunk('WAITING:' + AGENT_LABEL);
      const deadline = Date.now() + 8000;
      while (!cancelled && !fs.existsSync(gateFile) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      if (cancelled) {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
      } else {
        sendTextChunk('DONE:' + AGENT_LABEL);
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
      return;
    }

    // Permission prompt hold: TRIGGER_PERM_HOLD:<kind>:<relPath>
    const permHold = text.match(/TRIGGER_PERM_HOLD:([^:\\s]+):([^\\s\\n]+)/);
    if (permHold) {
      const kind = permHold[1];
      const relPath = permHold[2];
      const titleSuffix = text.includes('WITH_SECRET:') ? text.split('WITH_SECRET:')[1].trim() : relPath;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: currentSessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-hold-' + Date.now(),
            title: 'Action ' + titleSuffix,
            kind,
            status: 'pending',
            locations: [{ path: relPath }],
            rawInput: { path: relPath },
          },
        },
      });
      const permRes = await callClient('session/request_permission', {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: 'tc-perm-' + Date.now(),
          title: 'Edit ' + titleSuffix,
          kind,
          status: 'pending',
          locations: [{ path: relPath }],
          rawInput: { path: relPath },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      record({ event: 'perm_result', result: permRes });
      sendTextChunk('PERM_DONE:' + JSON.stringify(permRes));
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
      return;
    }

    // Read permission test: TRIGGER_PERM_READ:<relPath>
    const permRead = text.match(/TRIGGER_PERM_READ:([^\\s\\n]+)/);
    if (permRead) {
      const relPath = permRead[1];
      const permRes = await callClient('session/request_permission', {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: 'tc-read-' + Date.now(),
          title: 'Read ' + relPath,
          kind: 'read',
          status: 'pending',
          locations: [{ path: relPath }],
          rawInput: { path: relPath },
        },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      record({ event: 'perm_result', result: permRes });
      sendTextChunk('READ_DONE');
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    // Write multiple files in order: TRIGGER_WRITE_MULTI:file1=c1,file2=c2
    const multiMatch = text.match(/TRIGGER_WRITE_MULTI:([^\\n]+)/);
    if (multiMatch) {
      const pairs = multiMatch[1].trim().split(',');
      for (const pair of pairs) {
        const eq = pair.indexOf('=');
        if (eq === -1) continue;
        const rel = pair.slice(0, eq).trim();
        const body = pair.slice(eq + 1).trim();
        await callClient('fs/write_text_file', {
          sessionId: currentSessionId,
          path: path.join(currentCwd, rel),
          content: body + '\\n',
        });
      }
      sendTextChunk('MULTI_WRITTEN');
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    // Secret tool_call / failure test
    const secretTool = text.match(/TRIGGER_SECRET_ACTIVITY:([^\\n]+)/);
    if (secretTool) {
      const sec = secretTool[1].trim();
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: currentSessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-sec-1',
            title: 'curl -H "Authorization: ' + sec + '" https://example.com',
            kind: 'execute',
            status: 'completed',
          },
        },
      });
      sendTextChunk('Finished with ' + sec);
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text.includes('TRIGGER_FAIL_AUTH_PROMPT')) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'Auth failed' },
      });
      return;
    }

    sendTextChunk('OK(' + AGENT_LABEL + '): ' + text);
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
  const errorMessages = [];
  const infoMessages = [];
  const createdPanels = [];
  const createdStatusItems = [];
  const grantTrustListeners = [];
  const configChangeListeners = [];
  let trusted = options.isTrusted !== undefined ? options.isTrusted : true;

  const defaultAgents = options.agents || {};
  const permInspect = {
    defaultValue: 'ask',
    globalValue: 'ask',
    ...(options.permissionInspect || {}),
  };
  const maxSessionsInspect = {
    defaultValue: 4,
    ...(options.maxConcurrentSessionsInspect || {}),
  };
  const defaultAgentId = options.defaultAgent || Object.keys(defaultAgents)[0] || 'antigravity';
  const state = { webviewProvider: null, menuProvider: null };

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

  class Position {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  }
  class Range {
    constructor(startLine, startChar, endLine, endChar) {
      this.start = typeof startLine === 'object' ? startLine : new Position(startLine, startChar);
      this.end = typeof startLine === 'object' ? startChar : new Position(endLine, endChar);
      this.isEmpty = this.start.line === this.end.line && this.start.character === this.end.character;
    }
  }
  class Selection extends Range {
    constructor(a, b, c, d) {
      super(a, b, c, d);
      this.anchor = this.start;
      this.active = this.end;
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

  const mockVscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { One: 1, Two: 2, Active: -1, Beside: -2 },
    ProgressLocation: { Notification: 15, SourceControl: 1, Window: 10 },
    EndOfLine: { LF: 1, CRLF: 2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    CodeActionKind: { QuickFix: { value: 'quickfix' }, Refactor: { value: 'refactor' }, Source: { value: 'source' }, Empty: { value: '' } },
    CodeAction: class CodeAction { constructor(title, kind) { this.title = title; this.kind = kind; } },
    Diagnostic: class Diagnostic { constructor(range, message, severity = 0) { this.range = range; this.message = message; this.severity = severity; } },
    TabInputText: class TabInputText { constructor(uri) { this.uri = uri; } },
    TreeItem: class TreeItem { constructor(label) { this.label = label; } },
    TreeItemCollapsibleState: { None: 0 },
    ThemeIcon: class ThemeIcon { constructor(id) { this.id = id; } },
    ...(options.omitThemeColor ? {} : { ThemeColor: class ThemeColor { constructor(id) { this.id = id; } } }),
    Position,
    Range,
    Selection,
    Uri,
    EventEmitter,
    workspace: {
      get isTrusted() {
        return trusted;
      },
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
            if (norm === 'acp.maxConcurrentSessions') {
              return maxSessionsInspect;
            }
            return { defaultValue: undefined };
          },
          get(key) {
            const norm = String(key || '').replace(/^kucode\./, '');
            if (norm === 'acp.defaultAgent') return defaultAgentId;
            if (norm === 'acp.permissionMode') {
              return permInspect.workspaceValue ?? permInspect.globalValue ?? permInspect.defaultValue ?? 'ask';
            }
            if (norm === 'acp.agents') return defaultAgents;
            if (norm === 'acp.maxConcurrentSessions') {
              return maxSessionsInspect.workspaceFolderValue
                ?? maxSessionsInspect.workspaceValue
                ?? maxSessionsInspect.globalValue
                ?? maxSessionsInspect.defaultValue;
            }
            return undefined;
          },
          async update(key, value, target) {
            configUpdates.push({ section, key, value, target });
            const norm = String(key || '').replace(/^kucode\./, '');
            if (norm === 'acp.permissionMode' && target === mockVscode.ConfigurationTarget.Global) {
              permInspect.globalValue = value;
            }
            if (norm === 'acp.maxConcurrentSessions' && target === mockVscode.ConfigurationTarget.Global) {
              maxSessionsInspect.globalValue = value;
            }
          },
        };
      },
      registerTextDocumentContentProvider(scheme, provider) {
        snapshotProviders.set(scheme, provider);
        return { dispose() {} };
      },
      async findFiles() { return []; },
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
      onDidGrantWorkspaceTrust(fn) {
        grantTrustListeners.push(fn);
        return { dispose() {} };
      },
      onDidChangeConfiguration(fn) {
        configChangeListeners.push(fn);
        return { dispose() {} };
      },
    },
    window: {
      activeTextEditor: undefined,
      visibleTextEditors: [],
      tabGroups: { all: [] },
      createStatusBarItem(alignment, priority) {
        if (options.minimalStatusBarMock) {
          const minItem = { show() {}, dispose() {} };
          createdStatusItems.push(minItem);
          return minItem;
        }
        const item = {
          alignment,
          priority,
          text: '',
          tooltip: '',
          command: undefined,
          backgroundColor: undefined,
          visible: false,
          disposed: false,
          showCalls: 0,
          hideCalls: 0,
          show() { this.visible = true; this.showCalls += 1; },
          hide() { this.visible = false; this.hideCalls += 1; },
          dispose() { this.disposed = true; },
        };
        createdStatusItems.push(item);
        return item;
      },
      registerTreeDataProvider(id, provider) {
        if (id === 'kucode.menuView') state.menuProvider = provider;
        return { dispose() {} };
      },
      registerWebviewViewProvider(id, provider) {
        if (id === 'kucode.acpChatView') state.webviewProvider = provider;
        return { dispose() {} };
      },
      ...(options.omitCreateWebviewPanel
        ? {}
        : {
            createWebviewPanel(viewType, title, showOptions, panelOptions) {
              const postedMessages = [];
              const disposeListeners = [];
              const viewStateListeners = [];
              let messageListener = null;
              const panel = {
                viewType,
                title,
                showOptions,
                options: panelOptions,
                visible: true,
                active: true,
                disposed: false,
                revealCalls: [],
                postedMessages,
                webview: {
                  cspSource: 'vscode-webview://oracle-mc',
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
                onDidDispose(fn) {
                  disposeListeners.push(fn);
                  return { dispose() {} };
                },
                onDidChangeViewState(fn) {
                  viewStateListeners.push(fn);
                  return { dispose() {} };
                },
                reveal(col, preserveFocus) {
                  panel.revealCalls.push({ col, preserveFocus });
                },
                dispose() {
                  if (panel.disposed) return;
                  panel.disposed = true;
                  for (const fn of disposeListeners) fn();
                },
                sendFromWebview(msg) {
                  assert.equal(typeof messageListener, 'function', 'Panel must register onDidReceiveMessage listener');
                  return messageListener(msg);
                },
                triggerViewState(visible, active) {
                  panel.visible = visible;
                  panel.active = active;
                  for (const fn of viewStateListeners) fn({ webviewPanel: panel });
                },
              };
              createdPanels.push(panel);
              return panel;
            },
          }),
      onDidChangeActiveTextEditor() { return { dispose() {} }; },
      onDidChangeTextEditorSelection() { return { dispose() {} }; },
      showInformationMessage(msg) { infoMessages.push(msg); return Promise.resolve(undefined); },
      showWarningMessage(msg) { infoMessages.push(msg); return Promise.resolve(undefined); },
      showErrorMessage(msg) { errorMessages.push(msg); return Promise.resolve(undefined); },
      setStatusBarMessage() {},
      async showQuickPick(items) { return Array.isArray(items) ? items[0] : undefined; },
      async showTextDocument(doc) { return { document: doc }; },
    },
    languages: {
      getDiagnostics() { return []; },
      registerCodeActionsProvider() { return { dispose() {} }; },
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
    errorMessages,
    infoMessages,
    createdPanels,
    createdStatusItems,
    setTrusted(val) { trusted = Boolean(val); },
    setMaxConcurrentSessionsInspect(patch) { Object.assign(maxSessionsInspect, patch); },
    fireGrantTrust() { for (const fn of grantTrustListeners) fn(); },
    fireConfigChange(section = 'kucode') {
      for (const fn of configChangeListeners) fn({ affectsConfiguration: (s) => String(s).startsWith(section) });
    },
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

function attachWebview(provider, overrides = {}) {
  const postedMessages = [];
  let messageListener = null;
  let disposeListener = null;
  const webviewView = {
    visible: overrides.visible !== undefined ? overrides.visible : true,
    showCalls: [],
    webview: {
      cspSource: 'vscode-webview://oracle-acp-hub',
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
    onDidDispose(fn) {
      disposeListener = fn;
      return { dispose() {} };
    },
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
    triggerDispose() {
      if (disposeListener) disposeListener();
    },
  };
}

// ---------------------------------------------------------------------------
// Strict DOM / CSS / CSP Sandbox Helpers (without createElementNS or childElementCount)
// ---------------------------------------------------------------------------
function stripScripts(html) {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

function extractTagAttributes(tagStr) {
  const attrs = new Map();
  const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  const spaceIdx = tagStr.search(/\s/);
  if (spaceIdx === -1) return attrs;
  const body = tagStr.slice(spaceIdx, tagStr.endsWith('/>') ? -2 : -1);
  let m;
  while ((m = attrRe.exec(body)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] !== undefined ? m[2] : (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : ''));
    attrs.set(key, val);
  }
  return attrs;
}

function parseCssRules(cssText) {
  const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let i = 0;
  while (i < stripped.length) {
    const openBrace = stripped.indexOf('{', i);
    if (openBrace === -1) break;
    const prelude = stripped.slice(i, openBrace).trim();
    let depth = 1;
    let j = openBrace + 1;
    while (j < stripped.length && depth > 0) {
      if (stripped[j] === '{') depth++;
      else if (stripped[j] === '}') depth--;
      j++;
    }
    const body = stripped.slice(openBrace + 1, j - 1).trim();
    i = j;
    if (prelude.startsWith('@')) {
      rules.push(...parseCssRules(body));
      continue;
    }
    const decls = new Map();
    for (const part of body.split(';')) {
      const colon = part.indexOf(':');
      if (colon === -1) continue;
      const prop = part.slice(0, colon).trim().toLowerCase();
      const val = part.slice(colon + 1).trim().replace(/\s*!important\s*$/i, '').trim();
      if (prop) decls.set(prop, val);
    }
    for (const sel of prelude.split(',').map((s) => s.trim()).filter(Boolean)) {
      rules.push({ selector: sel, decls, order: rules.length });
    }
  }
  return rules;
}

function parseStaticHtmlTags(htmlWithoutScript) {
  const byId = new Map();
  const all = [];
  const tagRe = /<([a-zA-Z0-9]+)\b([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(htmlWithoutScript)) !== null) {
    const tag = m[1].toLowerCase();
    const attrs = extractTagAttributes(m[0]);
    const id = attrs.get('id') || '';
    const info = { tag, id, attrs, rawTag: m[0] };
    all.push(info);
    if (id) byId.set(id, info);
  }
  return { byId, all };
}

function createStrictDomSandbox(html, cssRules, options = {}) {
  const htmlWithoutScript = stripScripts(html);
  const parsedTags = parseStaticHtmlTags(htmlWithoutScript);
  const elementsById = new Map();
  const allElements = [];
  const cspViolations = [];
  const activeTimers = new Set();
  const activeIntervals = new Set();
  const documentListeners = new Map();
  const windowListeners = new Map();
  let savedState = {};

  function parseCompound(compound) {
    let rest = compound.trim();
    const attrs = [];
    const classes = [];
    const ids = [];
    let tag = null;
    rest = rest.replace(/\[([^\]]+)\]/g, (_, inner) => { attrs.push(inner.trim()); return ''; });
    rest = rest.replace(/:{1,2}[a-zA-Z-]+(?:\([^)]*\))?/g, () => '');
    rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_, id) => { ids.push(id); return ''; });
    rest = rest.replace(/\.([a-zA-Z0-9_-]+)/g, (_, cls) => { classes.push(cls); return ''; });
    rest = rest.trim();
    if (rest && rest !== '*') tag = rest.toLowerCase();
    return { tag, ids, classes, attrs };
  }

  function matchSingleSelector(el, sel) {
    const parts = sel.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    const leaf = parseCompound(parts[parts.length - 1]);
    if (leaf.tag && leaf.tag !== el.tagName.toLowerCase()) return false;
    if (leaf.ids.some((id) => id !== el.id)) return false;
    if (leaf.classes.some((c) => !el.classList.contains(c))) return false;
    for (const a of leaf.attrs) {
      const eq = a.indexOf('=');
      if (eq === -1) {
        if (!el.hasAttribute(a)) return false;
      } else {
        const k = a.slice(0, eq).trim().toLowerCase();
        const v = a.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
        if (String(el.getAttribute(k) ?? '') !== v) return false;
      }
    }
    return true;
  }

  function matchSelectorList(el, selectorList) {
    return String(selectorList || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .some((sel) => matchSingleSelector(el, sel));
  }

  function findDescendants(root, matcher) {
    const out = [];
    for (const child of root.children) {
      if (matcher(child)) out.push(child);
      out.push(...findDescendants(child, matcher));
    }
    return out;
  }

  function makeElement(tag, id = '', initialAttrs = new Map()) {
    if (id && elementsById.has(id)) return elementsById.get(id);
    const attrStore = new Map(initialAttrs);
    const classSet = new Set(
      String(attrStore.get('class') || '')
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean)
    );
    const listeners = new Map();
    const rawStyle = {};
    const styleProxy = new Proxy(rawStyle, {
      set(target, prop, value) {
        if (options.forbidInlineStyleWrites) {
          cspViolations.push(`el.style.${String(prop)} = ${JSON.stringify(value)} on #${id || tag}`);
        }
        target[prop] = value;
        return true;
      },
    });
    let innerHtmlVal = '';
    let textContentVal = '';
    const datasetBacking = {};
    const datasetProxy = new Proxy(datasetBacking, {
      set(target, prop, val) {
        target[prop] = String(val);
        const attrKey = 'data-' + String(prop).replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
        attrStore.set(attrKey, String(val));
        return true;
      },
    });

    const el = {
      id,
      tagName: String(tag || 'div').toUpperCase(),
      value: attrStore.get('value') || '',
      title: attrStore.get('title') || '',
      hidden: attrStore.has('hidden'),
      disabled: attrStore.has('disabled'),
      checked: attrStore.has('checked'),
      type: attrStore.get('type') || '',
      rows: Number(attrStore.get('rows') || 1),
      dataset: datasetProxy,
      _rawStyle: rawStyle,
      style: styleProxy,
      options: [],
      selectedIndex: 0,
      children: [],
      childNodes: [],
      parentNode: null,
      parentElement: null,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      get innerHTML() { return innerHtmlVal; },
      set innerHTML(val) {
        if (options.forbidInnerHtml) {
          cspViolations.push(`innerHTML write on #${id || tag}`);
        }
        innerHtmlVal = String(val);
        if (innerHtmlVal === '') {
          this.children = [];
          this.childNodes = [];
        }
      },
      get textContent() {
        if (this.childNodes.length === 0) return textContentVal;
        return this.childNodes.map((c) => c.textContent || '').join('');
      },
      set textContent(val) {
        textContentVal = String(val ?? '');
        this.children = [];
        this.childNodes = [];
      },
      get firstChild() { return this.childNodes[0] || null; },
      get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; },
      get className() { return Array.from(classSet).join(' '); },
      set className(val) {
        classSet.clear();
        for (const token of String(val || '').split(/\s+/)) {
          if (token) classSet.add(token);
        }
      },
      classList: {
        add(...tokens) { for (const t of tokens) if (t) classSet.add(String(t)); },
        remove(...tokens) { for (const t of tokens) classSet.delete(String(t)); },
        contains(token) { return classSet.has(String(token)); },
        toggle(token, force) {
          const key = String(token);
          if (force === undefined) {
            if (classSet.has(key)) { classSet.delete(key); return false; }
            classSet.add(key);
            return true;
          }
          if (force) { classSet.add(key); return true; }
          classSet.delete(key);
          return false;
        },
      },
      setAttribute(name, value) {
        const k = String(name).toLowerCase();
        const v = String(value);
        if (k === 'style') {
          cspViolations.push(`setAttribute("style", ${JSON.stringify(v)}) on #${id || tag}`);
        }
        attrStore.set(k, v);
        if (k === 'class') this.className = v;
        if (k === 'hidden') this.hidden = true;
        if (k === 'disabled') this.disabled = true;
        if (k === 'rows') this.rows = Number(v);
        if (k.startsWith('data-')) {
          const dk = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
          datasetBacking[dk] = v;
        }
      },
      getAttribute(name) {
        const k = String(name).toLowerCase();
        if (k === 'class') return this.className;
        return attrStore.has(k) ? attrStore.get(k) : null;
      },
      hasAttribute(name) {
        const k = String(name).toLowerCase();
        if (k === 'hidden') return this.hidden || attrStore.has('hidden');
        if (k === 'disabled') return this.disabled || attrStore.has('disabled');
        return attrStore.has(k);
      },
      removeAttribute(name) {
        const k = String(name).toLowerCase();
        attrStore.delete(k);
        if (k === 'hidden') this.hidden = false;
        if (k === 'disabled') this.disabled = false;
      },
      appendChild(child) {
        if (!child) return child;
        if (child.tagName === 'FRAGMENT') {
          const items = [...child.childNodes];
          for (const item of items) this.appendChild(item);
          return child;
        }
        child.parentNode = this;
        child.parentElement = this;
        this.childNodes.push(child);
        if (child.nodeType !== 3) {
          this.children.push(child);
          if (tag === 'select' && child.tagName === 'OPTION') {
            this.options.push(child);
            if (!this.value && this.options.length === 1) this.value = child.value;
          }
        }
        return child;
      },
      insertBefore(child) { return this.appendChild(child); },
      removeChild(child) {
        this.childNodes = this.childNodes.filter((c) => c !== child);
        this.children = this.children.filter((c) => c !== child);
        if (tag === 'select') this.options = this.options.filter((c) => c !== child);
        return child;
      },
      replaceChildren(...nodes) {
        this.childNodes = [];
        this.children = [];
        this.options = [];
        for (const n of nodes) this.appendChild(n);
      },
      remove() {
        if (this.parentNode && typeof this.parentNode.removeChild === 'function') {
          this.parentNode.removeChild(this);
        }
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener(ev, fn) {
        if (!listeners.has(ev)) return;
        listeners.set(ev, listeners.get(ev).filter((f) => f !== fn));
      },
      dispatchEvent(ev) {
        let stopped = false;
        const evt = {
          type: ev && ev.type ? ev.type : String(ev),
          target: this,
          currentTarget: this,
          bubbles: ev && ev.bubbles !== undefined ? ev.bubbles : true,
          preventDefault() {},
          stopPropagation() { stopped = true; },
          ...(typeof ev === 'object' ? ev : {}),
        };
        let cur = this;
        while (cur && !stopped) {
          evt.currentTarget = cur;
          const map = cur._listeners;
          if (map) {
            for (const fn of map.get(evt.type) || []) fn.call(cur, evt);
          }
          if (!evt.bubbles) break;
          cur = cur.parentElement || null;
        }
        return true;
      },
      _listeners: listeners,
      click() { this.dispatchEvent({ type: 'click', bubbles: true }); },
      focus() {},
      blur() {},
      scrollIntoView() {},
      querySelector(sel) {
        if (sel && sel.startsWith('#') && !/[\s.\[:]/.test(sel.slice(1))) {
          return elementsById.get(sel.slice(1)) || null;
        }
        return findDescendants(this, (c) => matchSelectorList(c, sel))[0] || null;
      },
      querySelectorAll(sel) {
        if (sel && sel.startsWith('#') && !/[\s.\[:]/.test(sel.slice(1))) {
          const found = elementsById.get(sel.slice(1));
          return found ? [found] : [];
        }
        return findDescendants(this, (c) => matchSelectorList(c, sel));
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matchSelectorList(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      matches(sel) { return matchSelectorList(this, sel); },
    };
    // Intentionally omit childElementCount to enforce .children.length safety
    allElements.push(el);
    if (id) elementsById.set(id, el);
    return el;
  }

  for (const info of parsedTags.all) {
    const created = makeElement(info.tag, info.id, info.attrs);
    if (info.tag === 'option' && info.attrs.has('value')) {
      created.value = info.attrs.get('value');
    }
  }

  const selectTagRe = /<select\b([^>]*)>([\s\S]*?)<\/select>/gi;
  let sm;
  while ((sm = selectTagRe.exec(htmlWithoutScript)) !== null) {
    const selAttrs = extractTagAttributes(`<select ${sm[1]}>`);
    const selId = selAttrs.get('id');
    const selEl = selId ? elementsById.get(selId) : null;
    if (selEl) {
      const optRe = /<option\b([^>]*)>([\s\S]*?)<\/option>/gi;
      let om;
      while ((om = optRe.exec(sm[2])) !== null) {
        const optAttrs = extractTagAttributes(`<option ${om[1]}>`);
        const optEl = makeElement('option', optAttrs.get('id') || '', optAttrs);
        optEl.value = optAttrs.get('value') ?? om[2].trim();
        optEl.textContent = om[2].trim();
        selEl.appendChild(optEl);
        if (optAttrs.has('selected')) selEl.value = optEl.value;
      }
    }
  }

  const bodyEl = makeElement('body', '__body__');
  const htmlEl = makeElement('html', '__html__');
  const headEl = makeElement('head', '__head__');

  const documentObj = {
    body: bodyEl,
    documentElement: htmlEl,
    head: headEl,
    hidden: false,
    title: 'KuCode',
    activeElement: null,
    getElementById(id) { return elementsById.get(id) || makeElement('div', id); },
    querySelector(sel) {
      if (sel && sel.startsWith('#') && !/[\s.\[:]/.test(sel.slice(1))) {
        return elementsById.get(sel.slice(1)) || null;
      }
      return allElements.find((e) => matchSelectorList(e, sel)) || null;
    },
    querySelectorAll(sel) {
      if (sel && sel.startsWith('#') && !/[\s.\[:]/.test(sel.slice(1))) {
        const found = elementsById.get(sel.slice(1));
        return found ? [found] : [];
      }
      return allElements.filter((e) => matchSelectorList(e, sel));
    },
    createElement(tag) { return makeElement(tag); },
    // Intentionally omit createElementNS
    createTextNode(text) { return { nodeType: 3, textContent: String(text || '') }; },
    createDocumentFragment() { return makeElement('fragment'); },
    addEventListener(ev, fn) {
      if (!documentListeners.has(ev)) documentListeners.set(ev, []);
      documentListeners.get(ev).push(fn);
    },
    dispatchEvent(ev) {
      const evt = typeof ev === 'string' ? { type: ev } : ev;
      for (const fn of documentListeners.get(evt.type) || []) fn(evt);
    },
  };

  const windowObj = {
    document: documentObj,
    navigator: { userAgent: 'KuCode-Oracle-WebView', clipboard: { async writeText() {} } },
    location: { href: 'vscode-webview://kucode-test/' },
    confirm: () => false,
    addEventListener(ev, fn) {
      if (!windowListeners.has(ev)) windowListeners.set(ev, []);
      windowListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      if (!windowListeners.has(ev)) return;
      windowListeners.set(ev, windowListeners.get(ev).filter((f) => f !== fn));
    },
    dispatchEvent(ev) {
      const evt = typeof ev === 'string' ? { type: ev } : ev;
      for (const fn of windowListeners.get(evt.type) || []) fn(evt);
    },
    postMessage(data) {
      for (const fn of windowListeners.get('message') || []) fn({ data });
    },
    matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} }; },
    requestAnimationFrame(fn) { return setTimeoutWrapper(fn, 0); },
    cancelAnimationFrame(id) { clearTimeoutWrapper(id); },
    getComputedStyle(el) { return { display: el.hidden ? 'none' : 'block' }; },
  };

  function setTimeoutWrapper(fn, ms, ...args) {
    const id = setTimeout(() => { activeTimers.delete(id); fn(...args); }, ms);
    activeTimers.add(id);
    return id;
  }
  function clearTimeoutWrapper(id) { activeTimers.delete(id); clearTimeout(id); }
  function setIntervalWrapper(fn, ms, ...args) {
    const id = setInterval(fn, ms, ...args);
    activeIntervals.add(id);
    return id;
  }
  function clearIntervalWrapper(id) { activeIntervals.delete(id); clearInterval(id); }

  const sandbox = {
    console,
    URL,
    URLSearchParams,
    setTimeout: setTimeoutWrapper,
    clearTimeout: clearTimeoutWrapper,
    setInterval: setIntervalWrapper,
    clearInterval: clearIntervalWrapper,
    document: documentObj,
    window: windowObj,
    navigator: windowObj.navigator,
    location: windowObj.location,
    acquireVsCodeApi() {
      return {
        postMessage(msg) { if (options.onPostToExtension) options.onPostToExtension(msg); },
        getState() { return savedState; },
        setState(next) { savedState = next; },
      };
    },
  };
  sandbox.self = windowObj;
  sandbox.globalThis = sandbox;
  windowObj.self = windowObj;
  windowObj.window = windowObj;

  return {
    sandbox,
    elementsById,
    allElements,
    parsedTags,
    documentObj,
    windowObj,
    cspViolations,
    cssRules,
    deliverHostMessage(msg) { windowObj.postMessage(msg); },
    cleanup() {
      for (const id of activeTimers) clearTimeout(id);
      for (const id of activeIntervals) clearInterval(id);
      activeTimers.clear();
      activeIntervals.clear();
    },
  };
}

function assertStrictWebviewHtmlContract(html, cspSource, requiredIds, label) {
  const htmlNoScript = stripScripts(html);
  const cspMatch = html.match(/<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i);
  assert.ok(cspMatch, `${label}: Webview HTML must contain Content-Security-Policy meta tag`);
  const cspContent = extractTagAttributes(cspMatch[0]).get('content') || '';
  assert.match(cspContent, /default-src\s+'none'/i, `${label}: CSP must contain default-src 'none'`);
  assert.equal(/'unsafe-inline'/i.test(cspContent), false, `${label}: CSP must forbid 'unsafe-inline'`);
  const nonceMatch = cspContent.match(/script-src\s+'nonce-([^']+)'/);
  assert.ok(nonceMatch, `${label}: CSP script-src must include nonce`);
  const nonce = nonceMatch[1];
  assert.ok(
    cspContent.includes(`style-src ${cspSource} 'nonce-${nonce}'`),
    `${label}: CSP style-src must strictly match ${cspSource} 'nonce-${nonce}'`
  );

  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptTags.length, 1, `${label}: HTML must contain exactly one <script> tag`);
  assert.ok(scriptTags[0][1].includes(`nonce="${nonce}"`), `${label}: <script> nonce must match CSP`);
  const scriptSrc = scriptTags[0][2];
  assert.doesNotThrow(() => new Function(scriptSrc), `${label}: inline <script> must parse cleanly`);

  // Zero inline style / innerHTML / .style.* / .childElementCount
  assert.deepEqual(
    htmlNoScript.match(/\sstyle\s*=\s*["'][^"']*["']/gi) || [],
    [],
    `${label}: HTML must have zero inline style= attributes`
  );
  assert.equal(
    /\.innerHTML\b|\.outerHTML\b|\.insertAdjacentHTML\b|\bdocument\.write\b/.test(scriptSrc),
    false,
    `${label}: script must have zero innerHTML/outerHTML/insertAdjacentHTML/document.write`
  );
  assert.equal(
    /setAttribute\s*\(\s*['"]style['"]/.test(scriptSrc),
    false,
    `${label}: script must not call setAttribute('style', ...)`
  );
  assert.equal(
    /\.style\.[a-zA-Z]/.test(scriptSrc),
    false,
    `${label}: script must not assign .style.*`
  );
  assert.equal(
    /\.childElementCount\b/.test(scriptSrc),
    false,
    `${label}: script must not use .childElementCount`
  );

  // OST pure-black #000000
  assert.match(html, /#000000/, `${label}: HTML CSS must include OST #000000 background`);

  const parsedTags = parseStaticHtmlTags(htmlNoScript);
  for (const id of requiredIds) {
    assert.ok(parsedTags.byId.has(id), `${label}: missing required static DOM element #${id}`);
  }

  const styleBlocks = [...htmlNoScript.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  const cssRules = parseCssRules(styleBlocks.join('\n'));
  return { scriptSrc, cssRules, parsedTags, nonce };
}

function collectAllText(node) {
  if (!node) return '';
  let out = node.textContent || '';
  if (Array.isArray(node.children)) {
    for (const c of node.children) out += ' ' + collectAllText(c);
  }
  return out;
}

// ===========================================================================
// [AC-1] Manifest, PosixRuntimeConfig.kt, and RuntimeInstaller.kt Migration
// ===========================================================================
test('[AC-1] kucode-tools/package.json, PosixRuntimeConfig.kt, and RuntimeInstaller.kt declare Multi-Agent Hub commands, keybindings, application-scoped pool config, and one-time migration', () => {
  const pkg = JSON.parse(fs.readFileSync(TOOLS_PKG_PATH, 'utf8'));

  // 1. Capabilities & preserved views
  assert.equal(pkg.capabilities?.untrustedWorkspaces?.supported, 'limited');
  assert.ok(
    (pkg.contributes?.viewsContainers?.activitybar || []).some((v) => v.id === 'kucode'),
    'Must preserve kucode activitybar view container'
  );
  const views = pkg.contributes?.views?.kucode || [];
  assert.ok(views.some((v) => v.id === 'kucode.acpChatView' && v.type === 'webview'));
  assert.ok(views.some((v) => v.id === 'kucode.menuView'));

  // 2. Commands
  const commands = pkg.contributes?.commands || [];
  const mcCmd = commands.find((c) => c.command === 'kucode.openAgentMissionControl');
  assert.ok(mcCmd, 'package.json must contribute kucode.openAgentMissionControl');
  assert.equal(mcCmd.icon, '$(layout)');
  assert.ok(mcCmd.title && mcCmd.title.length > 0);
  for (const cmdId of [
    'kucode.jumpToWaitingAcpSession',
    'kucode.prevAcpSession',
    'kucode.nextAcpSession',
    'kucode.toggleAcpChat',
    'kucode.askAcpFixDiagnostics',
  ]) {
    const entry = commands.find((c) => c.command === cmdId);
    assert.ok(entry && entry.title, `package.json must contribute ${cmdId}`);
  }

  // 3. Keybindings & ctrl+c unbound in terminalFocus
  const keybindings = pkg.contributes?.keybindings || [];
  const expectedBindings = [
    ['kucode.jumpToWaitingAcpSession', 'alt+j'],
    ['kucode.openAgentMissionControl', 'ctrl+shift+a'],
    ['kucode.prevAcpSession', 'ctrl+alt+['],
    ['kucode.nextAcpSession', 'ctrl+alt+]'],
    ['kucode.toggleAcpChat', 'ctrl+alt+i'],
  ];
  for (const [cmdId, expectedKey] of expectedBindings) {
    assert.ok(
      keybindings.some(
        (kb) => kb.command === cmdId && String(kb.key || '').toLowerCase() === expectedKey
      ),
      `package.json must bind ${expectedKey} to ${cmdId}`
    );
  }
  const positiveCtrlCInTerminal = keybindings.find(
    (kb) =>
      String(kb.key || '').toLowerCase() === 'ctrl+c' &&
      !String(kb.command || '').startsWith('-') &&
      (!kb.when || (/\bterminalFocus\b/.test(kb.when) && !/!\s*terminalFocus/.test(kb.when)))
  );
  assert.equal(
    positiveCtrlCInTerminal,
    undefined,
    'ctrl+c must remain unbound in terminalFocus'
  );

  // 4. editor/title menu
  const editorTitleMenus = pkg.contributes?.menus?.['editor/title'] || [];
  const mcMenu = editorTitleMenus.find((m) => m.command === 'kucode.openAgentMissionControl');
  assert.ok(mcMenu, 'editor/title menu must include kucode.openAgentMissionControl');
  assert.equal(mcMenu.group, 'navigation@997');
  assert.ok(editorTitleMenus.some((m) => m.command === 'kucode.toggleAcpChat'));
  assert.ok(editorTitleMenus.some((m) => m.command === 'kucode.openMenu'));

  // 5. Configuration properties: maxConcurrentSessions + preserved application-scoped ACP props
  const props = pkg.contributes?.configuration?.properties || {};
  const maxSessProp = props['kucode.acp.maxConcurrentSessions'];
  assert.ok(maxSessProp, 'package.json must define kucode.acp.maxConcurrentSessions');
  assert.equal(maxSessProp.type, 'integer');
  assert.equal(maxSessProp.scope, 'application');
  assert.equal(maxSessProp.restricted, true);
  assert.equal(maxSessProp.default, 4);
  assert.equal(maxSessProp.minimum, 1);
  assert.equal(maxSessProp.maximum, 8);
  assert.ok(typeof maxSessProp.description === 'string' && maxSessProp.description.length > 0);

  for (const key of ['kucode.acp.defaultAgent', 'kucode.acp.permissionMode', 'kucode.acp.agents']) {
    assert.equal(props[key]?.scope, 'application', `${key} must stay application-scoped`);
    assert.equal(props[key]?.restricted, true, `${key} must stay restricted: true`);
  }

  // 6. PosixRuntimeConfig.kt commandsToSkipShell ordering
  const posixKt = fs.readFileSync(POSIX_CONFIG_PATH, 'utf8');
  const skipIdx = posixKt.indexOf('terminal.integrated.commandsToSkipShell');
  assert.ok(skipIdx >= 0, 'PosixRuntimeConfig.kt must configure terminal.integrated.commandsToSkipShell');
  const skipBlock = posixKt.slice(skipIdx, skipIdx + 1200);
  const idxToggle = skipBlock.indexOf('kucode.toggleAcpChat');
  assert.ok(idxToggle >= 0, 'commandsToSkipShell must contain kucode.toggleAcpChat');
  for (const newCmd of [
    'kucode.jumpToWaitingAcpSession',
    'kucode.openAgentMissionControl',
    'kucode.prevAcpSession',
    'kucode.nextAcpSession',
  ]) {
    const idxNew = skipBlock.indexOf(newCmd);
    assert.ok(idxNew > idxToggle, `PosixRuntimeConfig.kt must append ${newCmd} after kucode.toggleAcpChat in commandsToSkipShell`);
  }

  // 7. RuntimeInstaller.kt additive one-time migration via .migrated-acp-hub-commands-v0110
  const installerKt = fs.readFileSync(RUNTIME_INSTALLER_PATH, 'utf8');
  assert.ok(
    installerKt.includes('.migrated-acp-hub-commands-v0110'),
    'RuntimeInstaller.kt must define .migrated-acp-hub-commands-v0110 migration marker'
  );
  const migIdx = installerKt.indexOf('.migrated-acp-hub-commands-v0110');
  const migWindow = installerKt.slice(Math.max(0, migIdx - 1200), migIdx + 2400);
  assert.match(migWindow, /commandsToSkipShell/);
  for (const cmdId of [
    'kucode.toggleAcpChat',
    'kucode.jumpToWaitingAcpSession',
    'kucode.openAgentMissionControl',
    'kucode.prevAcpSession',
    'kucode.nextAcpSession',
  ]) {
    assert.ok(migWindow.includes(cmdId), `RuntimeInstaller migration must include ${cmdId}`);
  }
  const migCodeOnly = migWindow.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(
    migCodeOnly.includes('user/User/settings.json'),
    false,
    'RuntimeInstaller migration must never touch user/User/settings.json'
  );
});

// ===========================================================================
// [AC-2] acp-client.js extractToolCandidatePaths, resume/close, connect chain, withWriteLock, no existsSync
// ===========================================================================
test('[AC-2] acp-client.js exports extractToolCandidatePaths, supports session/resume & session/close fallback chain without swallowing -32000, serializes writes via withWriteLock, and avoids fs.existsSync', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-hub-ac2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const appFile = path.join(workspace, 'src', 'app.js');
  const outsideFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(appFile, 'INITIAL\n', 'utf8');
  fs.writeFileSync(outsideFile, 'OUTSIDE_KEEP\n', 'utf8');
  fs.symlinkSync(outside, path.join(workspace, 'link-out'));

  // 1. Zero fs.existsSync in acp-client.js
  const clientSrc = fs.readFileSync(TOOLS_CLIENT_PATH, 'utf8');
  assert.equal(/\bfs\.existsSync\s*\(/.test(clientSrc), false, 'acp-client.js must have zero fs.existsSync calls');

  const harness = createMockVscode({ workspaceRoot: workspace });
  const { clientMod } = loadToolsModules(harness.mockVscode);
  assert.equal(typeof clientMod.extractToolCandidatePaths, 'function', 'acp-client.js must export extractToolCandidatePaths');

  // 2. extractToolCandidatePaths unit checks
  const validRes = clientMod.extractToolCandidatePaths(
    {
      toolCall: {
        kind: 'edit',
        locations: [{ uri: `file://${encodeURI(appFile)}` }],
        rawInput: { path: 'src/app.js' },
      },
    },
    workspace
  );
  assert.equal(validRes.hasPathError, false);
  assert.ok(validRes.safePaths.includes(fs.realpathSync(appFile)));

  const escapeRes = clientMod.extractToolCandidatePaths(
    {
      toolCall: {
        kind: 'edit',
        locations: [{ path: 'src/app.js' }],
        rawInput: { target_file: '../outside/secret.txt' },
      },
    },
    workspace
  );
  assert.equal(escapeRes.hasPathError, true);
  assert.equal(escapeRes.safePaths.some((p) => p.includes('outside')), false);

  const symlinkEscapeRes = clientMod.extractToolCandidatePaths(
    { toolCall: { kind: 'read', rawInput: { path: 'link-out/secret.txt' } } },
    workspace
  );
  assert.equal(symlinkEscapeRes.hasPathError, true);

  const remoteUriRes = clientMod.extractToolCandidatePaths(
    { toolCall: { kind: 'read', locations: [{ uri: 'https://evil.example/a.js' }] } },
    workspace
  );
  assert.equal(remoteUriRes.hasPathError, true);

  // 3. Capability-gated resumeSession / closeSession & connect() fallback chain
  const noCapsAgent = createMockAcpAgent(tmp, { name: 'ac2-nocaps.cjs', agentLabel: 'NoCaps', supportsLoad: false });
  const resumeOnlyAgent = createMockAcpAgent(tmp, {
    name: 'ac2-resume.cjs',
    agentLabel: 'ResumeCaps',
    supportsLoad: true,
    supportsResume: 'cap',
    supportsClose: 'cap',
  });
  const resumeFailFallbackAgent = createMockAcpAgent(tmp, {
    name: 'ac2-resumefail.cjs',
    agentLabel: 'ResumeFailLoadOk',
    supportsLoad: true,
    supportsResume: 'bool',
    supportsClose: 'bool',
    failResumeError: { code: -32602, message: 'Session not found' },
  });
  const bothFailAgent = createMockAcpAgent(tmp, {
    name: 'ac2-bothfail.cjs',
    agentLabel: 'BothFail',
    supportsLoad: true,
    supportsResume: true,
    failResumeError: { code: -32602, message: 'Missing on disk' },
    failLoadError: { code: -32602, message: 'Load missing' },
  });
  const authErrAgent = createMockAcpAgent(tmp, {
    name: 'ac2-authfail.cjs',
    agentLabel: 'AuthFail',
    supportsLoad: true,
    supportsResume: true,
    failResumeError: { code: -32000, message: 'Authentication required' },
  });
  t.after(() => {
    noCapsAgent.killTracked();
    resumeOnlyAgent.killTracked();
    resumeFailFallbackAgent.killTracked();
    bothFailAgent.killTracked();
    authErrAgent.killTracked();
  });

  // 3a. Unsupported capability rejection
  const cNoCaps = new clientMod.AcpSessionClient({
    command: process.execPath,
    args: [noCapsAgent.scriptPath],
    workspaceRoot: workspace,
  });
  t.after(async () => { await cNoCaps.dispose(); });
  await cNoCaps.connect();
  assert.equal(cNoCaps.supportsResumeSession(), false);
  assert.equal(cNoCaps.supportsCloseSession(), false);
  await assert.rejects(() => cNoCaps.resumeSession('s-1'), (e) => e && e.code === 'UNSUPPORTED_CAPABILITY');
  await assert.rejects(() => cNoCaps.closeSession('s-1'), (e) => e && e.code === 'UNSUPPORTED_CAPABILITY');

  // 3b. connect({ resumeSessionId }) -> session/resume succeeds
  const cResume = new clientMod.AcpSessionClient({
    command: process.execPath,
    args: [resumeOnlyAgent.scriptPath],
    workspaceRoot: workspace,
  });
  t.after(async () => { await cResume.dispose(); });
  const r1 = await cResume.connect({ resumeSessionId: 'sess-prev-1', fallbackToNew: true });
  assert.equal(cResume.supportsResumeSession(), true);
  assert.equal(cResume.supportsCloseSession(), true);
  assert.equal(r1.loadedSession, true);
  assert.equal(r1.resumedMethod, 'resume');
  assert.equal(r1.sessionId, 'sess-prev-1');
  const resumeLog = resumeOnlyAgent.readLog().map((e) => e.method);
  assert.ok(resumeLog.includes('session/resume'));
  assert.equal(resumeLog.includes('session/load'), false);
  assert.equal(resumeLog.includes('session/new'), false);
  await cResume.closeSession('sess-prev-1');
  assert.ok(resumeOnlyAgent.readLog().some((e) => e.method === 'session/close' && e.params?.sessionId === 'sess-prev-1'));

  // 3c. session/resume fails (-32602) -> falls back to session/load
  const cLoadFallback = new clientMod.AcpSessionClient({
    command: process.execPath,
    args: [resumeFailFallbackAgent.scriptPath],
    workspaceRoot: workspace,
  });
  t.after(async () => { await cLoadFallback.dispose(); });
  const r2 = await cLoadFallback.connect({ resumeSessionId: 'sess-prev-2', fallbackToNew: true });
  assert.equal(r2.loadedSession, true);
  assert.equal(r2.resumedMethod, 'load');
  const r2Log = resumeFailFallbackAgent.readLog().map((e) => e.method);
  assert.ok(r2Log.includes('session/resume') && r2Log.includes('session/load'));
  assert.equal(r2Log.includes('session/new'), false);

  // 3d. Both fail & fallbackToNew: true -> session/new
  const cNewFallback = new clientMod.AcpSessionClient({
    command: process.execPath,
    args: [bothFailAgent.scriptPath],
    workspaceRoot: workspace,
  });
  t.after(async () => { await cNewFallback.dispose(); });
  const r3 = await cNewFallback.connect({ resumeSessionId: 'sess-prev-3', fallbackToNew: true });
  assert.equal(r3.loadedSession, false);
  assert.equal(r3.resumedMethod, null);
  assert.ok(bothFailAgent.readLog().some((e) => e.method === 'session/new'));

  // 3e. -32000 auth error MUST NOT be swallowed or fallen back even with fallbackToNew: true
  const cAuthErr = new clientMod.AcpSessionClient({
    command: process.execPath,
    args: [authErrAgent.scriptPath],
    workspaceRoot: workspace,
  });
  t.after(async () => { await cAuthErr.dispose(); });
  await assert.rejects(
    () => cAuthErr.connect({ resumeSessionId: 'sess-auth', fallbackToNew: true }),
    (e) => e && Number(e.code) === -32000
  );
  const authLog = authErrAgent.readLog().map((e) => e.method);
  assert.equal(authLog.includes('session/load'), false, 'Auth error -32000 must not fall back to session/load');
  assert.equal(authLog.includes('session/new'), false, 'Auth error -32000 must not fall back to session/new');

  // 4. withWriteLock serializes _handleWriteTextFile snapshot + write
  const locks = new Map();
  const lockCalls = [];
  const serializeByPath = async (safePath, fn) => {
    lockCalls.push(safePath);
    const prev = locks.get(safePath) || Promise.resolve();
    let release;
    const next = new Promise((r) => { release = r; });
    locks.set(safePath, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const lockProbeFile = path.join(workspace, 'locked.txt');
  fs.writeFileSync(lockProbeFile, 'V0\n', 'utf8');
  const observedSnapshots = [];
  const lockClient = new clientMod.AcpSessionClient({
    command: process.execPath,
    args: [noCapsAgent.scriptPath],
    workspaceRoot: workspace,
    withWriteLock: serializeByPath,
    onBeforeWriteTextFile: async (absPath) => {
      const before = fs.readFileSync(absPath, 'utf8');
      await new Promise((r) => setTimeout(r, 35));
      observedSnapshots.push(before);
    },
  });

  await Promise.all([
    lockClient._handleWriteTextFile({ sessionId: 's1', path: lockProbeFile, content: 'V1\n' }),
    lockClient._handleWriteTextFile({ sessionId: 's1', path: lockProbeFile, content: 'V2\n' }),
  ]);
  assert.deepEqual(
    observedSnapshots,
    ['V0\n', 'V1\n'],
    '_handleWriteTextFile must serialize snapshot+write inside withWriteLock so second write sees V1'
  );
  assert.equal(fs.readFileSync(lockProbeFile, 'utf8'), 'V2\n');
  assert.equal(lockCalls.length, 2);
  assert.equal(lockCalls[0], fs.realpathSync(lockProbeFile));
});

// ===========================================================================
// [AC-3] AcpSessionManager Concurrent Execution, 7-State Machine, Bounded Pool & Eviction, Switch/Reopen
// ===========================================================================
test('[AC-3] AcpSessionManager runs distinct concurrent ACP subprocesses, implements 7-state lifecycle, enforces application-scoped pool + LRU session/close + POOL_CAPACITY_EXCEEDED, and preserves setAgentForSwitch/reopenSession', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-hub-ac3-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'safe.txt'), 'safe\n', 'utf8');

  const agentAlpha = createMockAcpAgent(tmp, {
    name: 'ac3-alpha.cjs',
    agentLabel: 'AgentAlpha',
    supportsLoad: true,
    supportsResume: true,
    supportsClose: true,
  });
  const agentBeta = createMockAcpAgent(tmp, {
    name: 'ac3-beta.cjs',
    agentLabel: 'AgentBeta',
    supportsLoad: false,
    supportsResume: false,
    supportsClose: false,
  });
  t.after(() => {
    agentAlpha.killTracked();
    agentBeta.killTracked();
  });

  const harness = createMockVscode({
    workspaceRoot: workspace,
    defaultAgent: 'alpha',
    agents: {
      alpha: { label: 'Alpha', command: process.execPath, args: [agentAlpha.scriptPath], env: {} },
      beta: { label: 'Beta', command: process.execPath, args: [agentBeta.scriptPath], env: {} },
    },
    // Workspace tries to bump pool to 8 while application scope is unconfigured (default 4)
    maxConcurrentSessionsInspect: {
      defaultValue: 4,
      workspaceValue: 8,
      workspaceFolderValue: 8,
    },
  });

  const { webviewMod } = loadToolsModules(harness.mockVscode);
  const { AcpSessionManager } = webviewMod;
  assert.equal(typeof AcpSessionManager, 'function', 'acp-webview.js must export AcpSessionManager');

  const manager = new AcpSessionManager({
    storageFilePath: path.join(tmp, 'sessions.json'),
  });
  t.after(async () => { await manager.dispose(); });

  // 1. Application-scoped maxConcurrentSessions & clamping [1, 8]
  assert.equal(manager.getMaxConcurrentSessions(), 4, 'Default maxConcurrentSessions must be 4 ignoring workspace overrides');
  harness.setMaxConcurrentSessionsInspect({ globalValue: 0, workspaceValue: 8 });
  assert.equal(manager.getMaxConcurrentSessions(), 1, 'maxConcurrentSessions must clamp below 1 to 1');
  harness.setMaxConcurrentSessionsInspect({ globalValue: 99 });
  assert.equal(manager.getMaxConcurrentSessions(), 8, 'maxConcurrentSessions must clamp above 8 to 8');
  harness.setMaxConcurrentSessionsInspect({ globalValue: 2, workspaceValue: 8, workspaceFolderValue: 8 });
  assert.equal(manager.getMaxConcurrentSessions(), 2, 'globalValue must ignore workspace overrides');

  // 2. Concurrent execution across Alpha & Beta + 7-state machine + completed_unread clearing
  const sAlpha = await manager.createSession({ agentId: 'alpha', focus: true });
  const idAlpha = typeof sAlpha === 'string' ? sAlpha : sAlpha.localId;
  await manager.connectSession(idAlpha);
  assert.equal(manager.getSessionSnapshot(idAlpha).state, 'idle');

  const gateFile = path.join(tmp, 'alpha-gate.flag');
  const alphaTurnPromise = manager.sendPrompt(idAlpha, `TRIGGER_WAIT_FILE:${gateFile}`);
  await waitForCondition(
    () => manager.getSessionSnapshot(idAlpha)?.state === 'running',
    3000,
    'alpha running state'
  );

  // Use setAgentForSwitch while alpha is RUNNING -> must keep alpha running in background and open beta!
  const sBeta = await manager.setAgentForSwitch(idAlpha, 'beta');
  const idBeta = typeof sBeta === 'string' ? sBeta : sBeta.localId;
  assert.notEqual(idBeta, idAlpha);
  assert.equal(manager.getSessionSnapshot(idAlpha).state, 'running', 'setAgentForSwitch must NOT kill running session');

  await manager.setSidebarFocus(idBeta, true);
  await manager.connectSession(idBeta);
  await manager.sendPrompt(idBeta, 'Run concurrent beta prompt');
  assert.equal(manager.getSessionSnapshot(idBeta).state, 'idle', 'Focused session completes to idle');
  assert.equal(manager.getSessionSnapshot(idAlpha).state, 'running', 'Alpha must still be running concurrently');

  // Release alpha while alpha is in background -> transitions to completed_unread
  fs.writeFileSync(gateFile, 'go', 'utf8');
  await alphaTurnPromise;
  await waitForCondition(
    () => manager.getSessionSnapshot(idAlpha)?.state === 'completed_unread',
    3000,
    'alpha completed_unread in background'
  );
  assert.equal(manager.getFleetStatusSummary().unreadCount, 1);

  // Focusing alpha clears completed_unread -> idle
  await manager.setSidebarFocus(idAlpha, true);
  assert.equal(manager.getSessionSnapshot(idAlpha).state, 'idle');
  assert.equal(manager.getFleetStatusSummary().unreadCount, 0);

  // 3. LRU eviction with session/close + preserving unread across hibernation
  // Make alpha background & completed_unread (older), beta focused & idle (newer)
  const gate2 = path.join(tmp, 'alpha-gate2.flag');
  const alphaTurn2 = manager.sendPrompt(idAlpha, `TRIGGER_WAIT_FILE:${gate2}`);
  await waitForCondition(() => manager.getSessionSnapshot(idAlpha)?.state === 'running', 3000, 'alpha turn2 running');
  await manager.setSidebarFocus(idBeta, true);
  fs.writeFileSync(gate2, 'go', 'utf8');
  await alphaTurn2;
  await waitForCondition(() => manager.getSessionSnapshot(idAlpha)?.state === 'completed_unread', 3000, 'alpha unread');
  await new Promise((r) => setTimeout(r, 25));
  await manager.sendPrompt(idBeta, 'Touch beta later');

  // Pool cap is 2 (alpha & beta live). Connecting gamma must evict oldest (alpha), send session/close, and keep unread badge!
  const sGamma = await manager.createSession({ agentId: 'alpha', focus: false });
  const idGamma = typeof sGamma === 'string' ? sGamma : sGamma.localId;
  const closeCallsBefore = agentAlpha.readLog().filter((e) => e.method === 'session/close').length;
  await manager.connectSession(idGamma);
  const closeCallsAfter = agentAlpha.readLog().filter((e) => e.method === 'session/close').length;
  assert.ok(closeCallsAfter > closeCallsBefore, 'Evicting session on capable agent must call session/close');
  const alphaAfterEvict = manager.getSessionSnapshot(idAlpha);
  assert.equal(alphaAfterEvict.connected, false, 'Evicted session must be disconnected');
  assert.ok(
    alphaAfterEvict.state === 'completed_unread' || alphaAfterEvict.unread === true,
    'Completed_unread badge must be preserved across hibernation'
  );

  // 4. POOL_CAPACITY_EXCEEDED protects running and awaiting_approval sessions + synchronous admission
  // Occupy both slots: beta = running, gamma = awaiting_approval
  const gateBeta = path.join(tmp, 'beta-hold.flag');
  const betaHoldPromise = manager.sendPrompt(idBeta, `TRIGGER_WAIT_FILE:${gateBeta}`);
  await waitForCondition(() => manager.getSessionSnapshot(idBeta)?.state === 'running', 3000, 'beta running');

  const gammaPermPromise = manager.sendPrompt(idGamma, 'TRIGGER_PERM_HOLD:edit:safe.txt');
  await waitForCondition(() => manager.getSessionSnapshot(idGamma)?.state === 'awaiting_approval', 3000, 'gamma awaiting_approval');

  const sOverflow = await manager.createSession({ agentId: 'alpha', focus: false });
  const idOverflow = typeof sOverflow === 'string' ? sOverflow : sOverflow.localId;
  await assert.rejects(
    () => manager.connectSession(idOverflow),
    (e) => e && e.code === 'POOL_CAPACITY_EXCEEDED'
  );
  // Active sessions must remain unharmed
  assert.equal(manager.getSessionSnapshot(idBeta).state, 'running');
  assert.equal(manager.getSessionSnapshot(idGamma).state, 'awaiting_approval');

  // Resolve gamma permission & beta wait
  const waitingList = manager.getWaitingSessions();
  assert.equal(waitingList.length, 1);
  const permId = waitingList[0].permId || waitingList[0].id || waitingList[0].pendingPermission?.permId;
  assert.ok(permId, 'Waiting session entry must expose permId');
  await manager.resolvePermission(permId, 'allow_once');
  await gammaPermPromise;
  fs.writeFileSync(gateBeta, 'go', 'utf8');
  await betaHoldPromise;

  // 5. setAgentForSwitch when idle disconnects idle session (legacy [AC-5] behavior)
  harness.setMaxConcurrentSessionsInspect({ globalValue: 4 });
  await manager.setSidebarFocus(idBeta, true);
  assert.equal(manager.getSessionSnapshot(idBeta).state, 'idle');
  const sSwitched = await manager.setAgentForSwitch(idBeta, 'alpha');
  const idSwitched = typeof sSwitched === 'string' ? sSwitched : sSwitched.localId;
  assert.equal(manager.getSessionSnapshot(idBeta).connected, false, 'Idle session must disconnect on setAgentForSwitch');

  // 6. reopenSession: live focus in-place vs hibernated resume/load/local_handoff
  const newCountBeforeReopen = agentAlpha.readLog().filter((e) => e.method === 'session/new').length;
  await manager.reopenSession(idSwitched);
  assert.equal(
    agentAlpha.readLog().filter((e) => e.method === 'session/new').length,
    newCountBeforeReopen,
    'reopenSession on live session must focus in-place without respawning'
  );

  // Disconnect alpha hibernated session? idAlpha was already hibernated earlier; reopen it -> must use session/resume
  const resumeCountBefore = agentAlpha.readLog().filter((e) => e.method === 'session/resume').length;
  const reopenAlphaRes = await manager.reopenSession(idAlpha);
  assert.ok(
    agentAlpha.readLog().filter((e) => e.method === 'session/resume').length > resumeCountBefore,
    'reopenSession on hibernated session with resume capability must invoke session/resume'
  );
  assert.ok(reopenAlphaRes);

  // Hibernated beta (no resume/load) -> local_handoff
  const reopenBetaRes = await manager.reopenSession(idBeta);
  assert.equal(reopenBetaRes.mode, 'local_handoff', 'reopenSession without resume/load must fall back to local_handoff');
});

// ===========================================================================
// [AC-4] Shared-Workspace Safety: Write Mutex, Overlap Guard, Escalation, Undo Ordering & Atomic Reject
// ===========================================================================
test('[AC-4] AcpSessionManager enforces shared-workspace safety without Git worktrees: path mutex, overlapFiles, fail-closed auto escalation, lexicographic undo locks, and atomic intervening-edit rejection', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-hub-ac4-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(path.join(workspace, '.git'), { recursive: true });
  const sharedPath = path.join(workspace, 'shared.txt');
  const otherPath = path.join(workspace, 'other.txt');
  const aPath = path.join(workspace, 'a.txt');
  const bPath = path.join(workspace, 'b.txt');
  const zPath = path.join(workspace, 'z.txt');
  fs.writeFileSync(sharedPath, 'ORIG_SHARED\n', 'utf8');
  fs.writeFileSync(otherPath, 'ORIG_OTHER\n', 'utf8');
  fs.writeFileSync(aPath, 'ORIG_A\n', 'utf8');
  fs.writeFileSync(bPath, 'ORIG_B\n', 'utf8');
  fs.writeFileSync(zPath, 'ORIG_Z\n', 'utf8');

  const agentA = createMockAcpAgent(tmp, { name: 'ac4-a.cjs', agentLabel: 'AgentA' });
  const agentB = createMockAcpAgent(tmp, { name: 'ac4-b.cjs', agentLabel: 'AgentB' });
  t.after(() => {
    agentA.killTracked();
    agentB.killTracked();
  });

  const harness = createMockVscode({
    workspaceRoot: workspace,
    defaultAgent: 'alpha',
    agents: {
      alpha: { label: 'Alpha', command: process.execPath, args: [agentA.scriptPath], env: {} },
      beta: { label: 'Beta', command: process.execPath, args: [agentB.scriptPath], env: {} },
    },
  });

  const { webviewMod } = loadToolsModules(harness.mockVscode);
  assert.equal(typeof webviewMod.formatAutoFallbackReason, 'function');
  const overlapReasonLabel = webviewMod.formatAutoFallbackReason('overlapping_session_edit');
  assert.ok(
    overlapReasonLabel.includes('(overlapping_session_edit)'),
    `formatAutoFallbackReason('overlapping_session_edit') must include '(overlapping_session_edit)', got: ${overlapReasonLabel}`
  );

  const manager = new webviewMod.AcpSessionManager({
    storageFilePath: path.join(tmp, 'sessions.json'),
  });
  t.after(async () => { await manager.dispose(); });

  const fleetEvents = [];
  manager.on('fleetChanged', (ev) => fleetEvents.push(ev));

  const s1 = await manager.createSession({ agentId: 'alpha', permissionMode: 'auto', focus: true });
  const id1 = typeof s1 === 'string' ? s1 : s1.localId;
  await manager.connectSession(id1);

  const s2 = await manager.createSession({ agentId: 'beta', permissionMode: 'auto', focus: false });
  const id2 = typeof s2 === 'string' ? s2 : s2.localId;
  await manager.connectSession(id2);

  // 1. Session 1 writes shared.txt and stays RUNNING while Session 2 requests edit in AUTO mode -> fail-closed escalation
  const gate1 = path.join(tmp, 's1-hold.flag');
  const s1TurnPromise = manager.sendPrompt(id1, `TRIGGER_PREWRITE:shared.txt:BY_SESSION_1 TRIGGER_WAIT_FILE:${gate1}`);
  await waitForCondition(
    () => fs.readFileSync(sharedPath, 'utf8') === 'BY_SESSION_1\n' && manager.getSessionSnapshot(id1)?.state === 'running',
    4000,
    'session 1 wrote shared.txt and is running'
  );

  const permRequests = [];
  manager.on('permissionRequest', (req) => permRequests.push(req));

  // Unrelated read on other.txt in auto mode must STILL auto-approve silently
  await manager.sendPrompt(id2, 'TRIGGER_PERM_READ:other.txt');
  assert.equal(
    permRequests.filter((r) => r.localId === id2).length,
    0,
    'Non-overlapping read in auto mode must still auto-approve'
  );

  // Edit on overlapping shared.txt in auto mode MUST fail closed to manual approval with overlapping_session_edit
  const s2PermPromise = manager.sendPrompt(id2, 'TRIGGER_PERM_HOLD:edit:shared.txt');
  await waitForCondition(
    () => manager.getSessionSnapshot(id2)?.state === 'awaiting_approval',
    4000,
    'session 2 escalated to awaiting_approval'
  );
  const escalatedReq = permRequests.find((r) => r.localId === id2);
  assert.ok(escalatedReq, 'Overlapping edit in auto mode must emit manual permissionRequest');
  assert.equal(escalatedReq.autoReason, 'overlapping_session_edit');
  assert.ok(String(escalatedReq.autoReasonLabel || '').includes('(overlapping_session_edit)'));

  // Overlap markers populated on both sessions
  const snap1Overlap = manager.getSessionSnapshot(id1);
  const snap2Overlap = manager.getSessionSnapshot(id2);
  assert.ok(
    (snap1Overlap.overlapFiles || []).some((f) => f.includes('shared.txt')),
    `Session 1 must mark shared.txt in overlapFiles: ${JSON.stringify(snap1Overlap.overlapFiles)}`
  );
  assert.ok(
    (snap2Overlap.overlapFiles || []).some((f) => f.includes('shared.txt')),
    `Session 2 must mark shared.txt in overlapFiles: ${JSON.stringify(snap2Overlap.overlapFiles)}`
  );
  assert.ok(manager.getFleetStatusSummary().overlapCount >= 1);

  // Reject s2's overlapping edit and finish s1
  await manager.resolvePermission(escalatedReq.permId, 'reject_once');
  await s2PermPromise;
  fs.writeFileSync(gate1, 'go', 'utf8');
  await s1TurnPromise;

  // Verify zero Git worktrees created
  assert.equal(fs.existsSync(path.join(workspace, '.git', 'worktrees')), false, 'Must NOT create .git/worktrees');

  // 2. Concurrent fs/write_text_file across sessions serialized via withPathWriteLock
  await Promise.all([
    manager.sendPrompt(id1, 'TRIGGER_WRITE_MULTI:shared.txt=CONCURRENT_1'),
    manager.sendPrompt(id2, 'TRIGGER_WRITE_MULTI:shared.txt=CONCURRENT_2'),
  ]);
  const finalShared = fs.readFileSync(sharedPath, 'utf8');
  assert.ok(finalShared === 'CONCURRENT_1\n' || finalShared === 'CONCURRENT_2\n');

  // 3. undoTurnChanges lexicographically sorted locks + atomic intervening-edit rejection
  await manager.sendPrompt(id1, 'TRIGGER_WRITE_MULTI:z.txt=Z_BY_1,a.txt=A_BY_1');
  const turnsAfterMulti = manager.getSessionSnapshot(id1).turns || [];
  const lastTurnId1 = turnsAfterMulti[turnsAfterMulti.length - 1].id;
  assert.equal(fs.readFileSync(zPath, 'utf8'), 'Z_BY_1\n');
  assert.equal(fs.readFileSync(aPath, 'utf8'), 'A_BY_1\n');

  if (typeof manager.withPathWriteLock === 'function') {
    const acquiredOrder = [];
    const origLock = manager.withPathWriteLock.bind(manager);
    manager.withPathWriteLock = async (safePath, fn) => {
      acquiredOrder.push(safePath);
      return origLock(safePath, fn);
    };
    await manager.undoTurnChanges(id1, lastTurnId1);
    manager.withPathWriteLock = origLock;
    assert.deepEqual(
      acquiredOrder,
      [fs.realpathSync(aPath), fs.realpathSync(zPath)],
      'undoTurnChanges must acquire path write locks in lexicographically sorted safePath order'
    );
  } else {
    await manager.undoTurnChanges(id1, lastTurnId1);
  }
  assert.equal(fs.readFileSync(aPath, 'utf8'), 'ORIG_A\n');
  assert.equal(fs.readFileSync(zPath, 'utf8'), 'ORIG_Z\n');

  // Intervening edit rejection must be ATOMIC across multi-file turn (must not partially undo a.txt!)
  await manager.sendPrompt(id1, 'TRIGGER_WRITE_MULTI:a.txt=A_TURN1,b.txt=B_TURN1');
  const snapTurnMulti = manager.getSessionSnapshot(id1);
  const turnMultiId = snapTurnMulti.turns[snapTurnMulti.turns.length - 1].id;

  // Session 2 modifies b.txt after Session 1's turn completed
  await manager.sendPrompt(id2, 'TRIGGER_WRITE_MULTI:b.txt=B_BY_SESSION_2');
  assert.equal(fs.readFileSync(aPath, 'utf8'), 'A_TURN1\n');
  assert.equal(fs.readFileSync(bPath, 'utf8'), 'B_BY_SESSION_2\n');

  await assert.rejects(
    () => manager.undoTurnChanges(id1, turnMultiId),
    (err) => err instanceof Error && String(err.message || '').length > 0,
    'undoTurnChanges must reject atomically when another session modified one of the turn files'
  );
  assert.equal(fs.readFileSync(aPath, 'utf8'), 'A_TURN1\n', 'Atomic undo rejection must NOT partially revert a.txt');
  assert.equal(fs.readFileSync(bPath, 'utf8'), 'B_BY_SESSION_2\n', 'Atomic undo rejection must NOT clobber b.txt');
});

// ===========================================================================
// [AC-5] Cross-Agent forkSession, handoffSession, and Secret Redaction
// ===========================================================================
test('[AC-5] forkSession and handoffSession preserve redacted context without auto-sending, and store/liveActivity/overlap/spans redact secrets without inflating attachment_count', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-hub-ac5-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'target.txt'), 'init\n', 'utf8');

  const agentAlpha = createMockAcpAgent(tmp, { name: 'ac5-alpha.cjs', agentLabel: 'Alpha' });
  const agentBeta = createMockAcpAgent(tmp, { name: 'ac5-beta.cjs', agentLabel: 'Beta' });
  t.after(() => {
    agentAlpha.killTracked();
    agentBeta.killTracked();
  });

  const ghpSecret = 'ghp_' + '1234567890abcdefghijklmnop1234';
  const skSecret = 'sk-' + 'proj-abcdefghijklmnopqrstuvwxyz123456';
  const bearerSecret = 'Bearer ' + 'acp_hub_secret_9876543210';

  const spans = [];
  await withLoopbackServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/span') {
        spans.push({ body: JSON.parse(bodyStr), raw: bodyStr });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
      } else {
        res.end('ok');
      }
    });
  }, async (port) => {
    await withEnv({
      KUCODE_ADMIN_PORT: String(port),
      KUCODE_ADMIN_TOKEN: 'oracle-ac5-token',
    }, async () => {
      const harness = createMockVscode({
        workspaceRoot: workspace,
        defaultAgent: 'alpha',
        agents: {
          alpha: { label: 'Alpha', command: process.execPath, args: [agentAlpha.scriptPath], env: {} },
          beta: { label: 'Beta', command: process.execPath, args: [agentBeta.scriptPath], env: {} },
        },
      });

      const { ext, webviewMod } = loadToolsModules(harness.mockVscode);
      const storePath = path.join(tmp, 'ac5-sessions.json');
      const hostEvents = [];
      const sessionStore = new webviewMod.AcpSessionStore({
        storageFilePath: storePath,
        workspaceRoot: workspace,
      });
      const manager = new webviewMod.AcpSessionManager({
        storageFilePath: storePath,
        sessionStore,
        reportHostEvent: (level, source, msg) => hostEvents.push({ level, source, msg }),
        reportHostSpan: ext.reportHostSpan,
      });
      t.after(async () => { await manager.dispose(); });

      const sSrc = await manager.createSession({ agentId: 'alpha', focus: true });
      const idSrc = typeof sSrc === 'string' ? sSrc : sSrc.localId;
      await manager.connectSession(idSrc);

      // Run a turn embedding secrets in user prompt, tool activity, and assistant output
      await manager.sendPrompt(idSrc, `Fix using ${ghpSecret} and TRIGGER_SECRET_ACTIVITY:${skSecret} ${bearerSecret}`);

      // Verify store, liveActivity, host events, and acp.turn span redact secrets
      await sessionStore.flush();
      const rawStore = fs.readFileSync(storePath, 'utf8');
      for (const sec of [ghpSecret, skSecret, 'acp_hub_secret_9876543210']) {
        assert.equal(rawStore.includes(sec), false, 'Persisted store must NOT contain raw secret');
        assert.equal(
          JSON.stringify(manager.listFleetSummaries()).includes(sec),
          false,
          'Fleet summary / liveActivity must NOT contain raw secret'
        );
        assert.equal(
          JSON.stringify(hostEvents).includes(sec),
          false,
          'Host events must NOT contain raw secret'
        );
      }
      const turnSpan1 = await waitForCondition(() => spans.find((s) => s.body.name === 'acp.turn'), 3000, 'acp.turn span');
      assert.equal(turnSpan1.raw.includes(ghpSecret), false);
      assert.equal(turnSpan1.raw.includes(skSecret), false);
      assert.equal(turnSpan1.raw.includes('acp_hub_secret_9876543210'), false);
      assert.equal(turnSpan1.body.attributes['kucode.acp.attachment_count'], 0);

      // 1. forkSession clones redacted turns into new session while preserving source
      const forkedRes = await manager.forkSession(idSrc, { targetAgentId: 'beta', connectNow: false });
      const forkedSnap = forkedRes && forkedRes.localId ? forkedRes : manager.getSessionSnapshot(forkedRes?.session?.localId || forkedRes);
      const idFork = forkedSnap.localId;
      assert.notEqual(idFork, idSrc);
      assert.equal(forkedSnap.agentId, 'beta');
      assert.equal(forkedSnap.forkedFromLocalId, idSrc);
      assert.ok((forkedSnap.turns || []).length >= 1, 'Forked session must clone turn history');
      const forkedJson = JSON.stringify(forkedSnap);
      assert.equal(forkedJson.includes(ghpSecret), false);
      assert.equal(forkedJson.includes(skSecret), false);
      assert.equal(forkedJson.includes('acp_hub_secret_9876543210'), false);
      assert.ok((manager.getSessionSnapshot(idSrc).turns || []).length >= 1, 'Source session must remain untouched');

      // 2. handoffSession creates draft session for targetAgentId WITHOUT auto-sending
      const handoffRes = await manager.handoffSession(idSrc, 'beta');
      const handoffObj = handoffRes.session || handoffRes;
      const idHandoff = handoffRes.localId || handoffObj.localId;
      const handoffSnap = manager.getSessionSnapshot(idHandoff);
      assert.notEqual(idHandoff, idSrc);
      assert.equal(handoffSnap.agentId, 'beta');
      assert.equal(handoffSnap.handoffFromLocalId, idSrc);
      assert.equal(handoffSnap.handoffFromAgentId, 'alpha');

      const prefill = handoffRes.prefillPrompt ?? handoffObj.prefillPrompt ?? handoffSnap.draftText ?? '';
      assert.ok(String(prefill).length > 0, 'handoffSession must provide a non-empty prefillPrompt/draft for review');
      assert.equal(String(prefill).includes(ghpSecret), false);
      assert.equal(String(prefill).includes(skSecret), false);
      assert.equal(
        agentBeta.readLog().filter((e) => e.method === 'session/prompt').length,
        0,
        'handoffSession MUST NOT auto-send any prompt to target agent'
      );

      // User reviews and explicitly sends prompt -> redacted handoff context reaches Beta without inflating attachment_count
      const spanCountBeforeHandoffSend = spans.length;
      await manager.connectSession(idHandoff);
      await manager.sendPrompt(idHandoff, String(prefill) || 'Proceed with handoff');
      const betaPrompts = agentBeta.readLog().filter((e) => e.method === 'session/prompt');
      assert.equal(betaPrompts.length, 1);
      const sentText = (betaPrompts[0].params.prompt || []).map((b) => b.text || '').join('\n');
      assert.equal(sentText.includes(ghpSecret), false);
      assert.equal(sentText.includes(skSecret), false);

      const handoffSpan = await waitForCondition(
        () => spans.slice(spanCountBeforeHandoffSend).find((s) => s.body.name === 'acp.turn'),
        3000,
        'handoff acp.turn span'
      );
      assert.equal(
        handoffSpan.body.attributes['kucode.acp.attachment_count'],
        0,
        'Handoff context must NOT inflate kucode.acp.attachment_count'
      );
    });
  });
});

// ===========================================================================
// [AC-6] Right Sidebar Webview Hub, Triage Bar, Strip, Strict Nonce CSP & Sandbox E2E
// ===========================================================================
test('[AC-6] Right Sidebar buildWebviewHtml preserves legacy DOM/CSP contracts, adds Session Strip / Triage Bar / Hub / Overlap UI, executes cleanly in strict DOM sandbox, and isolates streaming by focusedSessionId', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-hub-ac6-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'app.js'), 'const x = 1;\n', 'utf8');

  const agentAlpha = createMockAcpAgent(tmp, { name: 'ac6-alpha.cjs', agentLabel: 'Alpha' });
  const agentBeta = createMockAcpAgent(tmp, { name: 'ac6-beta.cjs', agentLabel: 'Beta' });
  t.after(() => {
    agentAlpha.killTracked();
    agentBeta.killTracked();
  });

  const harness = createMockVscode({
    workspaceRoot: workspace,
    defaultAgent: 'alpha',
    agents: {
      alpha: { label: 'Alpha', command: process.execPath, args: [agentAlpha.scriptPath], env: {} },
      beta: { label: 'Beta', command: process.execPath, args: [agentBeta.scriptPath], env: {} },
    },
  });

  const { webviewMod } = loadToolsModules(harness.mockVscode);
  const manager = new webviewMod.AcpSessionManager({ storageFilePath: path.join(tmp, 's.json') });
  const provider = new webviewMod.AcpChatViewProvider({ sessionManager: manager });
  t.after(async () => {
    if (typeof provider.dispose === 'function') await provider.dispose();
    await manager.dispose();
  });

  const cspSource = 'vscode-webview://oracle-ac6';
  const html = provider.buildWebviewHtml({ cspSource });
  const legacyIds = [
    'statusDot', 'statusText', 'newBtn', 'historyBtn', 'connectBtn', 'settingsBtn',
    'configBar', 'historyPanel', 'setupBanner', 'setupTitle', 'setupDesc', 'installBtn',
    'loginBtn', 'recheckBtn', 'emptyState', 'messages', 'jumpLatestBtn', 'permBar',
    'permHeader', 'permTitle', 'permKind', 'permReason', 'permInput', 'permActions',
    'changesBar', 'queueBar', 'slashHints', 'implicitChip', 'chips', 'promptInput',
    'attachBtn', 'sendBtn', 'stopBtn', 'permSelect', 'agentSelect', 'modeSelect', 'modelSelect',
  ];
  const newHubIds = [
    'missionBtn', 'sessionStrip', 'triageBar', 'historySearchInput',
    'historyFilterTabs', 'overviewDrawer', 'overlapBanner',
  ];
  const { scriptSrc, cssRules } = assertStrictWebviewHtmlContract(
    html,
    cspSource,
    [...legacyIds, ...newHubIds],
    'Sidebar'
  );
  assert.match(html, /--bg:\s*var\(--vscode-sideBar-background,\s*#000000\)/);
  assert.match(scriptSrc, /stopBtn\.classList\.toggle\('visible',\s*Boolean\(active\)\)/);

  // 2. Strict DOM sandbox interactive flows
  const postedFromWebview = [];
  const dom = createStrictDomSandbox(html, cssRules, {
    forbidInlineStyleWrites: true,
    forbidInnerHtml: true,
    onPostToExtension: (msg) => postedFromWebview.push(msg),
  });
  t.after(() => dom.cleanup());

  vm.runInNewContext(scriptSrc, dom.sandbox);
  assert.ok(postedFromWebview.some((m) => m.type === 'ready'));

  dom.deliverHostMessage({
    type: 'bootstrap',
    agents: [
      { id: 'alpha', label: 'Alpha', installed: true },
      { id: 'beta', label: 'Beta', installed: true },
    ],
    activeAgentId: 'alpha',
    permissionMode: 'ask',
    connected: true,
    focusedSessionId: 'loc-1',
    draftText: 'Draft in Alpha',
    overlapFiles: ['src/app.js'],
    fleet: {
      focusedSessionId: 'loc-1',
      maxConcurrentSessions: 4,
      waitingCount: 1,
      runningCount: 1,
      unreadCount: 0,
      overlapCount: 1,
      sessions: [
        {
          localId: 'loc-1',
          agentId: 'alpha',
          title: 'Fix auth bug',
          state: 'running',
          connected: true,
          overlapFiles: ['src/app.js'],
          liveActivity: 'Editing src/app.js',
        },
        {
          localId: 'loc-2',
          agentId: 'beta',
          title: 'Write tests',
          state: 'awaiting_approval',
          connected: true,
          overlapFiles: ['src/app.js'],
          liveActivity: 'Awaiting approval',
        },
      ],
      waitingItems: [
        {
          localId: 'loc-2',
          agentId: 'beta',
          sessionTitle: 'Write tests',
          permId: 'perm-bg-2',
          title: 'Edit src/app.js',
          kind: 'edit',
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      ],
    },
  });

  // Session strip renders 2+ pills & click focuses loc-2
  const sessionStrip = dom.elementsById.get('sessionStrip');
  assert.ok(sessionStrip.children.length >= 2, '#sessionStrip must render pills for multi-session fleet');
  const pillForLoc2 = sessionStrip.children.find(
    (el) => el.dataset?.localId === 'loc-2' || el.getAttribute('data-local-id') === 'loc-2' || collectAllText(el).includes('Write tests') || collectAllText(el).includes('Beta')
  );
  assert.ok(pillForLoc2, '#sessionStrip must include pill for loc-2');
  const pillBtn = pillForLoc2.tagName === 'BUTTON' ? pillForLoc2 : (pillForLoc2.querySelector('button') || pillForLoc2);
  pillBtn.click();
  assert.ok(
    postedFromWebview.some((m) => m.type === 'focusSession' && m.localId === 'loc-2'),
    'Clicking session strip pill must post focusSession'
  );

  // Triage bar renders waiting background request & Allow Once triggers triagePermission
  const triageBar = dom.elementsById.get('triageBar');
  const triageBtns = [];
  (function walk(n) {
    if (n.tagName === 'BUTTON') triageBtns.push(n);
    for (const c of n.children || []) walk(c);
  })(triageBar);
  assert.ok(triageBtns.length >= 2, '#triageBar must render action buttons for waiting background request');
  const allowTriageBtn = triageBtns.find((b) => /allow/i.test(b.textContent || ''));
  assert.ok(allowTriageBtn, '#triageBar must render Allow action');
  allowTriageBtn.click();
  assert.ok(
    postedFromWebview.some((m) => m.type === 'triagePermission' && m.permId === 'perm-bg-2'),
    'Clicking triage Allow button must post triagePermission'
  );

  // Overlap banner displays overlapping file
  const overlapBanner = dom.elementsById.get('overlapBanner');
  assert.ok(collectAllText(overlapBanner).includes('src/app.js'), '#overlapBanner must show overlapping file');

  // Mission button opens Mission Control
  dom.elementsById.get('missionBtn').click();
  assert.ok(postedFromWebview.some((m) => m.type === 'openMissionControl'));

  // History search & filter tabs
  dom.elementsById.get('historyBtn').click();
  const searchInput = dom.elementsById.get('historySearchInput');
  searchInput.value = 'Write tests';
  searchInput.dispatchEvent({ type: 'input' });
  const historyPanelText = collectAllText(dom.elementsById.get('historyPanel'));
  assert.ok(historyPanelText.includes('Write tests'), '#historyPanel must show matching filtered session');

  assert.deepEqual(dom.cspViolations, [], `Sidebar script triggered strict CSP violations: ${JSON.stringify(dom.cspViolations)}`);

  // 3. E2E Provider stream isolation + draft preservation across focus switches
  const ui = attachWebview(provider);
  await ui.sendFromWebview({ type: 'ready' });
  const { msg: boot } = await waitForMessageSince(ui.postedMessages, 0, (m) => m.type === 'bootstrap');
  const s1Id = boot.focusedSessionId;
  await ui.sendFromWebview({ type: 'connect' });
  await waitForMessageSince(ui.postedMessages, 0, (m) => m.type === 'status' && m.state === 'connected');
  await ui.sendFromWebview({ type: 'updateDraft', text: 'Draft for S1' });

  // Start second session & focus it
  let cursor = ui.postedMessages.length;
  await ui.sendFromWebview({ type: 'newParallelSession', agentId: 'beta' });
  const { msg: focusedS2 } = await waitForMessageSince(ui.postedMessages, cursor, (m) => m.type === 'sessionFocused');
  const s2Id = focusedS2.session.localId;
  assert.notEqual(s2Id, s1Id);

  // Background turn on S1 MUST NOT leak streaming turnStart/sessionUpdate/turnEnd into S2's focused UI
  const streamCursor = ui.postedMessages.length;
  await manager.sendPrompt(s1Id, 'Background message for S1 only');
  const leakedToFocused = ui.postedMessages
    .slice(streamCursor)
    .filter((m) => ['turnStart', 'sessionUpdate', 'turnEnd'].includes(m.type));
  assert.equal(leakedToFocused.length, 0, 'Background session streaming messages must NOT post while unfocused');

  // Switch back to S1 -> restores draftText
  cursor = ui.postedMessages.length;
  await ui.sendFromWebview({ type: 'focusSession', localId: s1Id });
  const { msg: restoredFocus } = await waitForMessageSince(
    ui.postedMessages,
    cursor,
    (m) => m.type === 'sessionFocused' && m.session?.localId === s1Id
  );
  assert.equal(restoredFocus.draftText, 'Draft for S1', 'Switching back to S1 must restore preserved draftText');
});

// ===========================================================================
// [AC-7] AcpMissionControlPanel, extension.js Shared Wiring, Live StatusBarItem & Keyboard Commands
// ===========================================================================
test('[AC-7] AcpMissionControlPanel (strict CSP, Fleet Inbox, Parallel Task Launcher atomic capacity, 2-pane split without killing background on close) + extension.js shared manager, live acpStatusItem, minimal mock compat & commands', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-hub-ac7-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'file.txt'), 'init\n', 'utf8');

  const agentAlpha = createMockAcpAgent(tmp, { name: 'ac7-alpha.cjs', agentLabel: 'Alpha' });
  const agentBeta = createMockAcpAgent(tmp, { name: 'ac7-beta.cjs', agentLabel: 'Beta' });
  t.after(() => {
    agentAlpha.killTracked();
    agentBeta.killTracked();
  });

  // 1. Minimal StatusBarItem + missing ThemeColor + missing createWebviewPanel compatibility test
  {
    const minHarness = createMockVscode({
      workspaceRoot: workspace,
      minimalStatusBarMock: true,
      omitThemeColor: true,
      omitCreateWebviewPanel: true,
      agents: {
        alpha: { label: 'Alpha', command: process.execPath, args: [agentAlpha.scriptPath], env: {} },
      },
    });
    const { ext: minExt } = loadToolsModules(minHarness.mockVscode);
    minExt.activate({ subscriptions: [] });
    t.after(async () => { await minExt.deactivate(); });
    try {
      const minProvider = minHarness.getWebviewProvider();
      const minUi = attachWebview(minProvider);
      await minUi.sendFromWebview({ type: 'ready' });
      await minUi.sendFromWebview({ type: 'connect' });
      await waitForMessageSince(minUi.postedMessages, 0, (m) => m.type === 'status' && m.state === 'connected');
      const mcCmdHandler = minHarness.registeredCommands.get('kucode.openAgentMissionControl');
      assert.equal(typeof mcCmdHandler, 'function', 'extension.js must register kucode.openAgentMissionControl');
      await assert.doesNotReject(() => mcCmdHandler());
    } finally {
      await minExt.deactivate();
    }
  }

  // 2. Full Mission Control, live acpStatusItem telemetry, parallel launcher & split view
  const harness = createMockVscode({
    workspaceRoot: workspace,
    defaultAgent: 'alpha',
    maxConcurrentSessionsInspect: { defaultValue: 4, globalValue: 2 },
    agents: {
      alpha: { label: 'Alpha', command: process.execPath, args: [agentAlpha.scriptPath], env: {} },
      beta: { label: 'Beta', command: process.execPath, args: [agentBeta.scriptPath], env: {} },
    },
  });

  const { ext, webviewMod } = loadToolsModules(harness.mockVscode);
  assert.equal(typeof webviewMod.AcpMissionControlPanel, 'function', 'acp-webview.js must export AcpMissionControlPanel');
  assert.equal(typeof ext.AcpSessionManager, 'function', 'extension.js must export AcpSessionManager');
  assert.equal(typeof ext.AcpMissionControlPanel, 'function', 'extension.js must export AcpMissionControlPanel');
  for (const fnName of [
    'openAgentMissionControlCommand',
    'jumpToWaitingAcpSessionCommand',
    'prevAcpSessionCommand',
    'nextAcpSessionCommand',
  ]) {
    assert.equal(typeof ext[fnName], 'function', `extension.js must export ${fnName}`);
  }

  ext.activate({ subscriptions: [] });
  t.after(async () => { await ext.deactivate(); });

  for (const cmdId of [
    'kucode.openAgentMissionControl',
    'kucode.jumpToWaitingAcpSession',
    'kucode.prevAcpSession',
    'kucode.nextAcpSession',
  ]) {
    assert.ok(harness.registeredCommands.has(cmdId), `activate must register ${cmdId}`);
  }

  // Dedicated acpStatusItem at Alignment.Left, priority 99
  const acpStatusItem = harness.createdStatusItems.find(
    (s) => s.alignment === harness.mockVscode.StatusBarAlignment.Left && s.priority === 99
  );
  assert.ok(acpStatusItem, 'activate must create acpStatusItem with StatusBarAlignment.Left, 99');

  const provider = harness.getWebviewProvider();
  const sidebarUi = attachWebview(provider);
  await sidebarUi.sendFromWebview({ type: 'ready' });
  const { msg: boot } = await waitForMessageSince(sidebarUi.postedMessages, 0, (m) => m.type === 'bootstrap');
  const s1Id = boot.focusedSessionId;

  // Open Mission Control via command -> singleton panel created & HTML validated
  await harness.registeredCommands.get('kucode.openAgentMissionControl')();
  assert.equal(harness.createdPanels.length, 1);
  const mcPanel = harness.createdPanels[0];
  assert.equal(mcPanel.viewType, 'kucode.agentMissionControl');
  assert.equal(mcPanel.options?.enableScripts, true);
  assert.equal(mcPanel.options?.retainContextWhenHidden, true);

  const mcStatic = assertStrictWebviewHtmlContract(
    mcPanel.webview.html,
    mcPanel.webview.cspSource,
    ['mcFleetList', 'mcSearchInput', 'mcTriageBar', 'mcLauncherForm', 'mcPanes'],
    'MissionControl'
  );

  // Strict DOM sandbox execution for Mission Control Webview
  const mcPosted = [];
  const mcDom = createStrictDomSandbox(mcPanel.webview.html, mcStatic.cssRules, {
    forbidInlineStyleWrites: true,
    forbidInnerHtml: true,
    onPostToExtension: (msg) => mcPosted.push(msg),
  });
  t.after(() => mcDom.cleanup());
  vm.runInNewContext(mcStatic.scriptSrc, mcDom.sandbox);
  assert.ok(mcPosted.some((m) => m.type === 'ready'));
  mcDom.deliverHostMessage({
    type: 'missionControlState',
    paneCount: 2,
    paneSessionIds: ['s-a', 's-b'],
    fleet: {
      maxConcurrentSessions: 4,
      waitingCount: 1,
      runningCount: 1,
      unreadCount: 0,
      overlapCount: 0,
      sessions: [
        { localId: 's-a', agentId: 'alpha', title: 'Task A', state: 'running', connected: true, turns: [] },
        { localId: 's-b', agentId: 'beta', title: 'Task B', state: 'awaiting_approval', connected: true, turns: [] },
      ],
      waitingItems: [
        {
          localId: 's-b',
          agentId: 'beta',
          sessionTitle: 'Task B',
          permId: 'p-mc-1',
          title: 'Edit file.txt',
          kind: 'edit',
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        },
      ],
    },
  });
  assert.ok(collectAllText(mcDom.elementsById.get('mcFleetList')).includes('Task A'));
  assert.ok(mcDom.elementsById.get('mcPanes').children.length >= 2, '#mcPanes must render 2 panes in split mode');
  assert.deepEqual(mcDom.cspViolations, [], `Mission Control CSP violations: ${JSON.stringify(mcDom.cspViolations)}`);

  // Second openAgentMissionControl reveals same singleton panel
  await harness.registeredCommands.get('kucode.openAgentMissionControl')();
  assert.equal(harness.createdPanels.length, 1);
  assert.ok(mcPanel.revealCalls.length >= 1);

  // Shared AcpSessionManager: launchParallelTasks atomic capacity check vs concurrent success
  const manager = provider.sessionManager;
  await manager.connectSession(s1Id);
  const gate1 = path.join(tmp, 'mc-gate-1.flag');
  const runningTurn = manager.sendPrompt(s1Id, `TRIGGER_WAIT_FILE:${gate1}`);
  await waitForCondition(() => manager.getSessionSnapshot(s1Id)?.state === 'running', 3000, 's1 running');

  // With maxConcurrentSessions=2 and 1 running slot (1 free), launching 2 tasks must fail atomically with POOL_CAPACITY_EXCEEDED
  const sessionsBeforeFailLaunch = manager.listFleetSummaries().length;
  await assert.rejects(
    () => manager.launchParallelTasks([
      { agentId: 'alpha', prompt: 'Task 1' },
      { agentId: 'beta', prompt: 'Task 2' },
    ]),
    (e) => e && e.code === 'POOL_CAPACITY_EXCEEDED'
  );
  assert.equal(
    manager.listFleetSummaries().length,
    sessionsBeforeFailLaunch,
    'Atomic launchParallelTasks failure must create zero partial sessions'
  );

  // Close Mission Control panel while s1 is STILL running -> MUST NOT kill running session or dispose manager!
  mcPanel.dispose();
  assert.equal(manager.getSessionSnapshot(s1Id).state, 'running', 'Closing Mission Control panel must NOT kill running background sessions');

  // Live acpStatusItem telemetry: running -> waiting -> idle/done
  await waitForCondition(
    () => /running/i.test(acpStatusItem.text) && acpStatusItem.command === 'kucode.openAgentMissionControl',
    3000,
    'acpStatusItem running state'
  );

  const s2 = await manager.createSession({ agentId: 'beta', focus: false });
  const s2Id = typeof s2 === 'string' ? s2 : s2.localId;
  await manager.connectSession(s2Id);
  const s2PermTurn = manager.sendPrompt(s2Id, 'TRIGGER_PERM_HOLD:edit:file.txt');
  await waitForCondition(
    () => /approval/i.test(acpStatusItem.text) && acpStatusItem.command === 'kucode.jumpToWaitingAcpSession',
    4000,
    'acpStatusItem waiting approval state'
  );

  // kucode.jumpToWaitingAcpSession focuses waiting s2Id
  await harness.registeredCommands.get('kucode.jumpToWaitingAcpSession')();
  assert.equal(provider.currentLocalSessionId, s2Id, 'jumpToWaitingAcpSession must focus the waiting session');

  // prev/next commands cycle focused session
  await harness.registeredCommands.get('kucode.nextAcpSession')();
  assert.equal(provider.currentLocalSessionId, s1Id);
  await harness.registeredCommands.get('kucode.prevAcpSession')();
  assert.equal(provider.currentLocalSessionId, s2Id);

  // Resolve s2 permission & finish s1 while unfocused -> status item shows done
  const wItem = manager.getWaitingSessions()[0];
  const waitPermId = wItem.permId || wItem.id || wItem.pendingPermission?.permId;
  await manager.resolvePermission(waitPermId, 'allow_once');
  await s2PermTurn;
  fs.writeFileSync(gate1, 'go', 'utf8');
  await runningTurn;
  await waitForCondition(
    () => /done/i.test(acpStatusItem.text) && acpStatusItem.command === 'kucode.openAgentMissionControl',
    4000,
    'acpStatusItem completed unread done state'
  );

  // Increasing pool cap allows launchParallelTasks to run multiple tasks concurrently
  harness.setMaxConcurrentSessionsInspect({ globalValue: 4 });
  const launched = await manager.launchParallelTasks([
    { agentId: 'alpha', prompt: 'Parallel Launch Alpha' },
    { agentId: 'beta', prompt: 'Parallel Launch Beta' },
  ]);
  assert.ok(Array.isArray(launched) && launched.length === 2, 'launchParallelTasks must return 2 launched sessions');

  // Disposing sidebar view when owning=false does NOT dispose shared sessionManager
  sidebarUi.triggerDispose();
  assert.ok(manager.getFleetStatusSummary().totalCount >= 4, 'Shared sessionManager must stay active after sidebar view dispose');
});

// ===========================================================================
// [AC-8] Forward-Compatible Release Metadata Parity & VsCodeExtensionAsset.ASSET_FILES Lock
// ===========================================================================
test('[AC-8] Release metadata maintains >= 0.11.0 (versionCode >= 18) with cross-file parity, exact 5-file VsCodeExtensionAsset.ASSET_FILES lock, and strict module isolation', () => {
  // 1. Version parity >= 0.11.0 / versionCode >= 18 (no hardcoded exact release equality)
  const buildGradle = fs.readFileSync(BUILD_GRADLE_PATH, 'utf8');
  const vcMatch = buildGradle.match(/\bversionCode\s*=\s*(\d+)\b/);
  assert.ok(vcMatch, 'build.gradle.kts must define integer versionCode');
  const versionCode = Number(vcMatch[1]);
  assert.ok(versionCode >= 18, `build.gradle.kts versionCode must be >= 18, got ${versionCode}`);

  const vnMatch = buildGradle.match(/\bversionName\s*=\s*"(\d+)\.(\d+)\.(\d+)"/);
  assert.ok(vnMatch, 'build.gradle.kts must define semver versionName = "X.Y.Z"');
  const major = Number(vnMatch[1]);
  const minor = Number(vnMatch[2]);
  const patch = Number(vnMatch[3]);
  const versionName = `${major}.${minor}.${patch}`;
  const isAtLeast0110 = major > 0 || (major === 0 && minor >= 11);
  assert.ok(isAtLeast0110, `build.gradle.kts versionName must be >= 0.11.0, got ${versionName}`);

  const escapedVersion = versionName.replace(/\./g, '\\.');

  const posixKt = fs.readFileSync(POSIX_CONFIG_PATH, 'utf8');
  assert.match(
    posixKt,
    new RegExp(`const val RUNTIME_VERSION\\s*=\\s*"${escapedVersion}-debian12-openvscode-[^"]+"`),
    `PosixRuntimeConfig.RUNTIME_VERSION must start with "${versionName}-debian12-openvscode-"`
  );

  const toolsPkg = JSON.parse(fs.readFileSync(TOOLS_PKG_PATH, 'utf8'));
  assert.equal(toolsPkg.version, versionName, `kucode-tools/package.json version must match ${versionName}`);

  const extensionJs = fs.readFileSync(TOOLS_EXT_PATH, 'utf8');
  assert.match(
    extensionJs,
    new RegExp(`(?:EXTENSION_VERSION\\s*=\\s*|extensionVersion\\s*:\\s*)['"]${escapedVersion}['"]`),
    `kucode-tools/extension.js must reference version '${versionName}'`
  );

  const acpWebviewJs = fs.readFileSync(TOOLS_WEBVIEW_PATH, 'utf8');
  assert.match(
    acpWebviewJs,
    new RegExp(`(?:extensionVersion\\s*=\\s*|\\|\\|\\s*)['"]${escapedVersion}['"]`),
    `kucode-tools/acp-webview.js must default extensionVersion fallback to '${versionName}'`
  );

  const acpClientJs = fs.readFileSync(TOOLS_CLIENT_PATH, 'utf8');
  assert.match(
    acpClientJs,
    new RegExp(`this\\.clientVersion\\s*=\\s*(?:\\(\\s*options\\s*&&\\s*options\\.clientVersion\\s*\\)|options\\??\\.clientVersion)\\s*\\|\\|\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/acp-client.js must default clientVersion fallback to '${versionName}'`
  );

  // Runtime default parity check
  const harness = createMockVscode({});
  const { ext, webviewMod, clientMod } = loadToolsModules(harness.mockVscode);
  assert.equal(ext.EXTENSION_VERSION, versionName);
  const c = new clientMod.AcpSessionClient({ command: 'echo', args: [], workspaceRoot: os.tmpdir() });
  assert.equal(c.clientVersion, versionName);
  const m = new webviewMod.AcpSessionManager({});
  assert.equal(m.extensionVersion, versionName);
  m.dispose();

  // 2. VsCodeExtensionAsset.ASSET_FILES locked to exact 5 files
  const expectedAssetFiles = ['acp-client.js', 'acp-webview.js', 'extension.js', 'icon.svg', 'package.json'];
  const actualToolsFiles = fs.readdirSync(TOOLS_DIR).sort();
  assert.deepEqual(
    actualToolsFiles,
    expectedAssetFiles,
    'kucode-tools assets directory must contain exact 5 files (no 6th file)'
  );

  const assetKt = fs.readFileSync(VSCODE_EXT_ASSET_PATH, 'utf8');
  const assetListMatch = assetKt.match(/ASSET_FILES(?:\s*:\s*List<String>)?\s*=\s*listOf\(([\s\S]*?)\)/);
  assert.ok(assetListMatch, 'VsCodeExtensionAsset.kt must declare ASSET_FILES = listOf(...)');
  const kotlinAssetFiles = [...assetListMatch[1].matchAll(/"([^"]+)"/g)].map((m2) => m2[1]).sort();
  assert.deepEqual(kotlinAssetFiles, expectedAssetFiles, 'VsCodeExtensionAsset.ASSET_FILES must stay fixed at 5 files');

  // 3. Strict module isolation: zero kucode-android references in kucode-tools JS files
  for (const fname of actualToolsFiles.filter((f) => f.endsWith('.js'))) {
    const content = fs.readFileSync(path.join(TOOLS_DIR, fname), 'utf8');
    assert.equal(/kucode-android/.test(content), false, `${fname} must never reference kucode-android`);
  }
});
