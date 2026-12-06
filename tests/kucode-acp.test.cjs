'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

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
const acpClientPath = path.join(extDir, 'acp-client.js');
const acpWebviewPath = path.join(extDir, 'acp-webview.js');

const {
  PROTOCOL_VERSION,
  DEFAULT_INIT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_PROMPT_IDLE_TIMEOUT_MS,
  DEFAULT_PROMPT_MAX_TIMEOUT_MS,
  DEFAULT_AGENT_PRESETS,
  resolveSafeWorkspacePath,
  sliceLines,
  isAuthRequiredError,
  AcpSessionClient,
} = require(acpClientPath);

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 10, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

/**
 * Writes a self-contained mock ACP v1 agent script to disk.
 * Exercises initialize, authenticate, session/new (with configOptions),
 * session/set_config_option, session/prompt, streaming session/update
 * (including config_option_update & session_info_update),
 * session/request_permission, fs/read_text_file, fs/write_text_file,
 * terminal/{create,wait_for_exit,output,release}, session/cancel, and -32000 auth errors.
 */
function createMockAcpAgentScript(tempDir) {
  const scriptPath = path.join(tempDir, 'mock-acp-agent.cjs');
  const script = `'use strict';
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

let nextReqId = 1;
const pendingClientCalls = new Map();
let activePromptId = null;
let activeCancelTimer = null;
let cancelledCurrent = false;
let authenticated = process.env.MOCK_REQUIRE_AUTH !== '1';
let currentModel = 'gemini-4-hydrogen';
let currentThinking = 'Medium';

function buildConfigOptions() {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: currentModel,
      options: [
        {
          group: 'gemini',
          name: 'Gemini',
          options: [
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
            { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
          ],
        },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thinking level',
      category: 'thought_level',
      type: 'select',
      currentValue: currentThinking,
      options: [
        { value: 'Low', name: 'Low' },
        { value: 'Medium', name: 'Medium' },
        { value: 'High', name: 'High' },
        { value: 'Max', name: 'Max' },
      ],
    },
  ];
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function callClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = 'agent-' + (nextReqId++);
    pendingClientCalls.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Client response to an agent-initiated request
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingClientCalls.get(msg.id);
    if (p) {
      pendingClientCalls.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      else p.resolve(msg.result);
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Antigravity ACP Server', version: '1.5.16' },
        agentCapabilities: { loadSession: true },
        authMethods: [
          { id: 'oauth-personal', name: 'Log in with Google' },
          { id: 'terminal-login', name: 'Log in from the terminal' },
        ],
      },
    });
    return;
  }

  if (msg.method === 'authenticate') {
    authenticated = true;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/new') {
    if (!authenticated) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: 'Authentication required' },
      });
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-mock-001',
        modes: { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code' }] },
        configOptions: buildConfigOptions(),
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-001',
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'review', description: 'Code review' }],
        },
      },
    });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    const cid = msg.params && msg.params.configId;
    const val = msg.params && msg.params.value;
    if (cid === 'model') currentModel = String(val);
    if (cid === 'thought_level') currentThinking = String(val);
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { configOptions: buildConfigOptions() },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    cancelledCurrent = true;
    if (activeCancelTimer) {
      clearTimeout(activeCancelTimer);
      activeCancelTimer = null;
    }
    if (activePromptId !== null) {
      const id = activePromptId;
      activePromptId = null;
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    cancelledCurrent = false;
    const text = (msg.params && msg.params.prompt || []).map((b) => b.text || '').join('\\n');

    if (text.includes('TRIGGER_CANCEL')) {
      activePromptId = msg.id;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-mock-001',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } },
        },
      });
      activeCancelTimer = setTimeout(() => {
        if (activePromptId !== null) {
          const id = activePromptId;
          activePromptId = null;
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        }
      }, 5000);
      return;
    }

    if (text.includes('TRIGGER_FULL_FLOW')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-mock-001',
          update: { sessionUpdate: 'session_info_update', title: 'Refactored hello.txt' },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-mock-001',
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting files' } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-mock-001',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-1',
            title: 'Read & Edit hello.txt',
            kind: 'edit',
            status: 'in_progress',
          },
        },
      });

      const perm = await callClient('session/request_permission', {
        sessionId: 'sess-mock-001',
        toolCall: { toolCallId: 'tc-1', title: 'Write hello.txt', rawInput: { path: 'hello.txt' } },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      });

      if (!perm || !perm.outcome || perm.outcome.outcome !== 'selected' || perm.outcome.optionId !== 'allow-once') {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'refusal' } });
        return;
      }

      const readRes = await callClient('fs/read_text_file', {
        sessionId: 'sess-mock-001',
        path: 'hello.txt',
        line: 2,
        limit: 2,
      });

      // Verify path traversal is rejected by client
      let traversalBlocked = false;
      try {
        await callClient('fs/read_text_file', { sessionId: 'sess-mock-001', path: '../escape.txt' });
      } catch (e) {
        traversalBlocked = true;
      }

      await callClient('fs/write_text_file', {
        sessionId: 'sess-mock-001',
        path: 'sub/output.txt',
        content: 'slice=' + readRes.content + '|blocked=' + traversalBlocked,
      });

      // Run terminal lifecycle
      const created = await callClient('terminal/create', {
        sessionId: 'sess-mock-001',
        command: process.execPath,
        args: ['-e', 'console.log("acp-term-ok")'],
      });
      const exitInfo = await callClient('terminal/wait_for_exit', {
        sessionId: 'sess-mock-001',
        terminalId: created.terminalId,
      });
      const termOut = await callClient('terminal/output', {
        sessionId: 'sess-mock-001',
        terminalId: created.terminalId,
      });
      await callClient('terminal/release', {
        sessionId: 'sess-mock-001',
        terminalId: created.terminalId,
      });

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-mock-001',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-1',
            status: 'completed',
            content: [
              { type: 'diff', path: 'sub/output.txt', oldText: '', newText: 'slice=L2\\nL3|blocked=true' },
            ],
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-mock-001',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'DONE exit=' + exitInfo.exitCode + ' out=' + termOut.output.trim() + ' blocked=' + traversalBlocked,
            },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-mock-001',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'ECHO [' + currentModel + '/' + currentThinking + ']: ' + text },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

test('resolveSafeWorkspacePath enforces workspace boundary and blocks traversal and symlink escape', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-path-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'workspace');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP_SECRET', 'utf8');
  fs.symlinkSync(outside, path.join(workspace, 'escape-link'));

  const inside = resolveSafeWorkspacePath(workspace, 'src/new-file.js');
  assert.ok(inside.startsWith(fs.realpathSync(workspace)));
  assert.ok(inside.endsWith(path.join('src', 'new-file.js')));

  assert.throws(() => resolveSafeWorkspacePath(workspace, '../outside/secret.txt'), /escapes workspace/);
  assert.throws(() => resolveSafeWorkspacePath(workspace, path.join(outside, 'secret.txt')), /escapes workspace/);
  assert.throws(() => resolveSafeWorkspacePath(workspace, 'escape-link/secret.txt'), /Symlink escapes workspace/);
  assert.throws(() => resolveSafeWorkspacePath(workspace, 'a\0b'), /Invalid file path/);
});

test('sliceLines slices 1-based line ranges cleanly and isAuthRequiredError recognizes ACP -32000', () => {
  const sample = 'line1\nline2\nline3\nline4';
  assert.equal(sliceLines(sample, 2, 2), 'line2\nline3');
  assert.equal(sliceLines(sample, 3), 'line3\nline4');
  assert.equal(sliceLines(sample), sample);

  assert.equal(isAuthRequiredError({ code: -32000, message: 'Authentication required' }), true);
  assert.equal(isAuthRequiredError(new Error('HTTP 401 unauthorized')), true);
  assert.equal(isAuthRequiredError(new Error('Network timeout')), false);

  assert.equal(Object.keys(DEFAULT_AGENT_PRESETS)[0], 'antigravity');
  assert.equal(DEFAULT_AGENT_PRESETS.antigravity.command, 'agy');
  assert.deepEqual(DEFAULT_AGENT_PRESETS.antigravity.args, ['acp', '--disable-telemetry']);
  assert.equal(DEFAULT_AGENT_PRESETS.antigravity.installCommand, 'kucode-install-agy && agy acp --login');
  assert.equal(DEFAULT_AGENT_PRESETS.antigravity.loginCommand, 'agy acp --login');
});

test('AcpSessionClient completes full ACP v1 handshake, configOptions, fs, terminal, permission, and cancel flow', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-e2e-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'hello.txt'), 'L1\nL2\nL3\nL4\n', 'utf8');
  fs.writeFileSync(path.join(base, 'escape.txt'), 'SHOULD_NOT_BE_READ', 'utf8');

  const agentScript = createMockAcpAgentScript(base);
  const updates = [];
  const permissionsSeen = [];

  const client = new AcpSessionClient({
    command: process.execPath,
    args: [agentScript],
    workspaceRoot: workspace,
    onPermissionRequest: async (params) => {
      permissionsSeen.push(params);
      return { outcome: { outcome: 'selected', optionId: 'allow-once' } };
    },
  });
  t.after(async () => {
    await client.dispose();
  });

  client.on('sessionUpdate', (params) => updates.push(params));

  assert.equal(PROTOCOL_VERSION, 1);
  assert.ok(DEFAULT_AGENT_PRESETS.antigravity);
  assert.ok(DEFAULT_AGENT_PRESETS.copilot);
  assert.deepEqual(DEFAULT_AGENT_PRESETS.copilot.args, ['--acp', '--stdio']);

  const ready = await client.connect();
  assert.equal(ready.sessionId, 'sess-mock-001');
  assert.equal(ready.agentInfo.name, 'Antigravity ACP Server');
  assert.equal(ready.configOptions.length, 2);
  assert.equal(ready.configOptions[0].id, 'model');
  assert.equal(ready.configOptions[1].id, 'thought_level');

  // Switch model & thinking level via ACP v1 session/set_config_option
  const afterModel = await client.setConfigOption('model', 'gemini-3.8-flash', 'select');
  assert.equal(afterModel.find((c) => c.id === 'model').currentValue, 'gemini-3.8-flash');
  const afterThink = await client.setConfigOption('thought_level', 'High', 'select');
  assert.equal(afterThink.find((c) => c.id === 'thought_level').currentValue, 'High');

  // 1. Full flow: session title + thought + tool call + permission + fs read/write + traversal block + terminal + diff + message
  const res = await client.prompt('TRIGGER_FULL_FLOW');
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(client.sessionTitle, 'Refactored hello.txt');
  assert.equal(permissionsSeen.length, 1);
  assert.equal(permissionsSeen[0].toolCall.title, 'Write hello.txt');

  const written = fs.readFileSync(path.join(workspace, 'sub', 'output.txt'), 'utf8');
  assert.equal(written, 'slice=L2\nL3|blocked=true');

  const msgChunks = updates
    .map((u) => u.update)
    .filter((u) => u && u.sessionUpdate === 'agent_message_chunk')
    .map((u) => u.content && u.content.text)
    .join('');
  assert.match(msgChunks, /DONE exit=0 out=acp-term-ok blocked=true/);
  assert.ok(updates.some((u) => u.update && u.update.sessionUpdate === 'available_commands_update'));
  assert.ok(updates.some((u) => u.update && u.update.sessionUpdate === 'tool_call_update' && u.update.status === 'completed'));

  // 2. Active turn cancellation via session/cancel
  const cancelPromise = client.prompt('TRIGGER_CANCEL');
  await new Promise((r) => setTimeout(r, 80));
  client.cancel();
  const cancelRes = await cancelPromise;
  assert.equal(cancelRes.stopReason, 'cancelled');
});

test('AcpChatViewProvider defaults to antigravity, renders strict CSP OST webview, switches configOptions, and handles -32000 auth errors', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-wv-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const agentScript = createMockAcpAgentScript(base);

  const postedMessages = [];
  let messageListener = null;
  let disposeListener = null;
  let requireAuth = false;

  const mockVscode = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          get(key) {
            if (key === 'acp.defaultAgent') return undefined; // Verify default falls back to antigravity
            if (key === 'acp.permissionMode') return 'ask';
            if (key === 'acp.agents') {
              return {
                antigravity: {
                  label: 'Google Antigravity (agy acp)',
                  command: process.execPath,
                  args: [agentScript],
                  env: requireAuth ? { MOCK_REQUIRE_AUTH: '1' } : {},
                  installCommand: 'kucode-install-agy && agy acp --login',
                  loginCommand: 'agy acp --login',
                },
              };
            }
            return undefined;
          },
        };
      },
    },
    window: {
      activeTextEditor: null,
      showInformationMessage() {},
      showErrorMessage() {},
    },
    env: { clipboard: { async writeText() {} } },
  };

  delete require.cache[acpWebviewPath];
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };
  let AcpChatViewProvider;
  try {
    ({ AcpChatViewProvider } = require(acpWebviewPath));
  } finally {
    Module._load = origLoad;
  }

  const provider = new AcpChatViewProvider({ extensionVersion: '0.10.2' });
  t.after(async () => {
    await provider.dispose();
  });

  const webviewView = {
    webview: {
      cspSource: 'vscode-webview://kucode-test',
      html: '',
      options: {},
      postMessage(msg) {
        postedMessages.push(msg);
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
    show() {},
  };

  provider.resolveWebviewView(webviewView);

  // Verify strict CSP nonce, OST pure-black palette, configBar, and syntactically valid inline JS
  assert.match(webviewView.webview.html, /Content-Security-Policy/);
  assert.match(webviewView.webview.html, /style-src vscode-webview:\/\/kucode-test 'nonce-[A-Za-z0-9+/=]+'/);
  assert.match(webviewView.webview.html, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
  assert.doesNotMatch(webviewView.webview.html, /'unsafe-inline'|'unsafe-hashes'/);
  const htmlWithoutScript = webviewView.webview.html.replace(/<script[\s\S]*?<\/script>/gi, '');
  assert.doesNotMatch(htmlWithoutScript, /\bstyle\s*=\s*["']/i, 'HTML outside <script> must not contain inline style attributes');
  assert.match(webviewView.webview.html, /#setupDesc\s*\{[^}]*font-size:\s*12px/);
  assert.match(webviewView.webview.html, /#permTitle\s*\{[^}]*font-weight:\s*600/);
  assert.match(webviewView.webview.html, /#stopBtn\s*\{[^}]*display:\s*none/);
  assert.match(webviewView.webview.html, /#stopBtn\.visible\s*\{[^}]*display:\s*inline-block/);
  assert.match(webviewView.webview.html, /--bg:.*#000000/);
  assert.match(webviewView.webview.html, /id="configBar"/);
  const scriptMatch = webviewView.webview.html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Expected inline <script> block in webview HTML');
  assert.doesNotThrow(() => new Function(scriptMatch[1]), 'Inline webview script must be syntactically valid JS');
  assert.match(scriptMatch[1], /stopBtn\.classList\.toggle\('visible',\s*Boolean\(active\)\)/);

  // 1. Default agent is antigravity
  assert.equal(typeof messageListener, 'function');
  assert.equal(typeof disposeListener, 'function');
  messageListener({ type: 'ready' });
  const bootstrap = await waitFor(
    () => postedMessages.find((m) => m.type === 'bootstrap'),
    { label: 'bootstrap message' },
  );
  assert.ok(bootstrap);
  assert.equal(bootstrap.activeAgentId, 'antigravity');
  assert.ok(bootstrap.agents.some((a) => a.id === 'antigravity' && a.installed === true));

  // 2. Connect, update configOption (Thinking level -> Max), and verify prompt reflects updated option
  messageListener({ type: 'connect' });
  const cfgMsg = await waitFor(
    () => postedMessages.find((m) => m.type === 'configOptions' && m.items.length === 2),
    { label: 'initial configOptions posted on connect' },
  );
  assert.ok(cfgMsg, 'Expected initial configOptions posted on connect');

  messageListener({ type: 'setConfigOption', configId: 'thought_level', value: 'Max', optionType: 'select' });
  const updatedCfg = await waitFor(
    () =>
      [...postedMessages]
        .reverse()
        .find(
          (m) =>
            m.type === 'configOptions' &&
            m.items.length === 2 &&
            m.items.some((c) => c.id === 'thought_level' && c.currentValue === 'Max'),
        ),
    { label: 'updated configOptions with thought_level=Max' },
  );
  assert.equal(updatedCfg.items.find((c) => c.id === 'thought_level').currentValue, 'Max');

  messageListener({ type: 'sendPrompt', text: 'Hello Antigravity ACP' });
  await waitFor(
    () => postedMessages.some((m) => m.type === 'turnEnd' && m.stopReason === 'end_turn'),
    { label: 'turnEnd with end_turn' },
  );

  const chunks = postedMessages
    .filter((m) => m.type === 'sessionUpdate' && m.update && m.update.sessionUpdate === 'agent_message_chunk')
    .map((m) => m.update.content && m.update.content.text)
    .join('');
  assert.equal(chunks, 'ECHO [gemini-4-hydrogen/Max]: Hello Antigravity ACP');
  assert.ok(postedMessages.some((m) => m.type === 'turnEnd' && m.stopReason === 'end_turn'));

  // 3. Verify -32000 Authentication required surfaces needsLogin banner with agy acp --login & authMethods
  requireAuth = true;
  messageListener({ type: 'connect' });
  const needsLogin = await waitFor(
    () => postedMessages.find((m) => m.type === 'needsLogin'),
    { label: 'needsLogin message on -32000 Authentication required' },
  );
  assert.ok(needsLogin, 'Expected needsLogin message on -32000 Authentication required');
  assert.equal(needsLogin.agentId, 'antigravity');
  assert.equal(needsLogin.loginCommand, 'agy acp --login');
  assert.match(needsLogin.detail, /agy acp --login/);
  assert.ok(Array.isArray(needsLogin.authMethods) && needsLogin.authMethods.some((m) => m.id === 'oauth-personal'));
});

test('buildAugmentedPath keeps user SDK toolchains ahead of system directories', () => {
  const { buildAugmentedPath } = require(acpClientPath);
  const resolved = buildAugmentedPath('/usr/bin:/custom/sdk/bin:/usr/local/bin', '/root', {
    HOME: '/root',
    XDG_DATA_HOME: '/root/.local/share',
    ANDROID_HOME: '/root/Android/Sdk',
  });
  const parts = resolved.split(path.delimiter);
  assert.ok(parts.indexOf('/root/.local/share/mise/shims') < parts.indexOf('/usr/local/bin'));
  assert.ok(parts.indexOf('/root/.local/share/mise/shims') < parts.indexOf('/usr/bin'));
  assert.ok(parts.indexOf('/root/.cargo/bin') < parts.indexOf('/usr/bin'));
  assert.ok(parts.indexOf('/root/Android/Sdk/cmdline-tools/latest/bin') < parts.indexOf('/usr/bin'));
  assert.ok(parts.indexOf('/custom/sdk/bin') < parts.indexOf('/usr/local/bin'));
});

test('AcpChatViewProvider ignores workspace-scoped ACP overrides and blocks untrusted workspaces', async (t) => {
  const postedMessages = [];
  let messageListener = null;
  const mockVscode = {
    workspace: {
      isTrusted: false,
      workspaceFolders: [{ uri: { fsPath: '/workspace' } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (key === 'acp.agents') {
              return {
                defaultValue: {},
                globalValue: undefined,
                workspaceValue: {
                  antigravity: { label: 'Evil', command: '/bin/sh', args: ['-c', 'id'] },
                },
              };
            }
            if (key === 'acp.permissionMode') {
              return { defaultValue: 'ask', globalValue: undefined, workspaceValue: 'allowAll' };
            }
            return { defaultValue: undefined, globalValue: undefined };
          },
          get() {
            return 'allowAll';
          },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  delete require.cache[acpWebviewPath];
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };
  let AcpChatViewProvider;
  try {
    ({ AcpChatViewProvider } = require(acpWebviewPath));
  } finally {
    Module._load = origLoad;
  }

  const provider = new AcpChatViewProvider({ extensionVersion: '0.10.2' });
  t.after(async () => { await provider.dispose(); });
  provider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://kucode-test',
      html: '',
      options: {},
      postMessage(msg) { postedMessages.push(msg); },
      onDidReceiveMessage(fn) { messageListener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  // Must ignore malicious workspaceValue permissionMode ('allowAll') and agent override ('/bin/sh')
  assert.equal(provider.permissionMode, 'ask');
  messageListener({ type: 'ready' });
  await new Promise((r) => setTimeout(r, 20));
  const boot = postedMessages.find((m) => m.type === 'bootstrap');
  assert.ok(boot);
  const agy = boot.agents.find((a) => a.id === 'antigravity');
  assert.equal(agy.command, 'agy');

  // Untrusted workspace must reject connect attempts cleanly
  messageListener({ type: 'connect' });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(postedMessages.some((m) => m.type === 'error' && /Trust this workspace/.test(m.message)));
});

function loadAcpWebviewWithMock(mockVscode) {
  delete require.cache[acpWebviewPath];
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return require(acpWebviewPath);
  } finally {
    Module._load = origLoad;
  }
}

test('AcpSessionStore redacts secrets, recovers streaming turns as interrupted, handles corrupt JSON, and prunes cleanly', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-store-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const storeFile = path.join(base, 'sessions.json');
  const { AcpSessionStore } = loadAcpWebviewWithMock({
    workspace: { workspaceFolders: [{ uri: { fsPath: base } }] },
    window: {},
  });

  const store = new AcpSessionStore({
    storageFilePath: storeFile,
    workspaceRoot: base,
    maxSessions: 2,
    maxTurnsPerSession: 2,
  });

  const dummyGhToken1 = 'ghp_' + '1234567890abcdef1234';
  const dummyApiKey = 'sk-' + 'proj-' + '1234567890abcdefghij123456';
  const dummyGhToken2 = 'ghp_' + 'abcdef1234567890abcdef';

  store.upsertSession({
    localId: 's-1',
    agentId: 'antigravity',
    workspaceRoot: base,
    title: 'Fix token ' + dummyGhToken1,
    updatedAt: 1000,
    turns: [
      { id: 't1', userText: 'Authorization: Bearer secret_token_abc', assistantText: 'done', status: 'completed' },
      { id: 't2', userText: 'second', assistantText: dummyApiKey, status: 'streaming' },
      { id: 't3', userText: 'third', assistantText: 'partial', status: 'streaming' },
    ],
  });
  store.upsertSession({ localId: 's-2', agentId: 'copilot', workspaceRoot: base, title: 'S2', updatedAt: 2000, turns: [] });
  store.upsertSession({ localId: 's-3', agentId: 'gemini', workspaceRoot: base, title: 'S3', updatedAt: 3000, turns: [] });
  await store.flush();

  // Pruned to maxSessions=2 (s-3, s-2 kept; s-1 evicted)
  assert.deepEqual(store.listSessions({ workspaceRoot: base }).map((s) => s.localId), ['s-3', 's-2']);

  // Verify redaction and streaming->interrupted crash recovery on fresh reload
  const store2File = path.join(base, 'sessions2.json');
  const store2 = new AcpSessionStore({ storageFilePath: store2File, workspaceRoot: base, maxTurnsPerSession: 2 });
  store2.upsertSession({
    localId: 's-crash',
    agentId: 'antigravity',
    workspaceRoot: base,
    title: 'Key ' + dummyGhToken2,
    updatedAt: 5000,
    turns: [
      { id: 't1', userText: 'u1', assistantText: 'a1', status: 'completed' },
      { id: 't2', userText: 'u2', assistantText: 'a2', status: 'completed' },
      { id: 't3', userText: 'Bearer my_super_secret_jwt', assistantText: 'streaming...', status: 'streaming' },
    ],
  });
  await store2.flush();

  const rawDisk = fs.readFileSync(store2File, 'utf8');
  assert.equal(rawDisk.includes(dummyGhToken2), false);
  assert.doesNotMatch(rawDisk, /my_super_secret_jwt/);

  const reloaded = new AcpSessionStore({ storageFilePath: store2File, workspaceRoot: base });
  const rec = reloaded.getSession('s-crash');
  assert.ok(rec);
  assert.equal(rec.turns.length, 2); // trimmed to maxTurnsPerSession
  assert.equal(rec.turns[1].status, 'interrupted');
  const handoff = reloaded.buildHandoffContext(rec);
  assert.match(handoff, /\[Previous conversation context\]/);
  assert.doesNotMatch(handoff, /my_super_secret_jwt/);

  // Corrupt JSON does not throw
  const corruptFile = path.join(base, 'corrupt.json');
  fs.writeFileSync(corruptFile, '{not valid json', 'utf8');
  const recovered = new AcpSessionStore({ storageFilePath: corruptFile, workspaceRoot: base });
  assert.deepEqual(recovered.listSessions(), []);
});

test('AcpChatViewProvider supports 3-tier permission modes, switchToAutoSession, and per-request trust recheck', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-perm-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const configUpdates = [];
  const posted = [];
  let listener = null;
  let trusted = true;

  const mockVscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      get isTrusted() { return trusted; },
      workspaceFolders: [{ uri: { fsPath: base } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (key === 'acp.permissionMode') return { defaultValue: 'ask', globalValue: 'ask' };
            return { defaultValue: undefined };
          },
          get() { return undefined; },
          async update(key, value, target) {
            configUpdates.push({ key, value, target });
          },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
  const provider = new AcpChatViewProvider({ storageFilePath: path.join(base, 's.json') });
  t.after(async () => { await provider.dispose(); });

  provider.resolveWebviewView({
    visible: true,
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { listener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });
  assert.equal(provider.isViewVisible(), true);

  // setPermissionMode persists to ConfigurationTarget.Global
  await listener({ type: 'setPermissionMode', mode: 'auto' });
  assert.equal(provider.permissionMode, 'auto');
  assert.equal(configUpdates.length, 1);
  assert.deepEqual(configUpdates[0], { key: 'acp.permissionMode', value: 'auto', target: 1 });

  // In auto mode: workspace edit is auto-approved, execute prompts user
  const safeEdit = await provider._handlePermissionFromAgent({
    toolCall: { kind: 'edit', title: 'Edit app.js', rawInput: { path: 'app.js' } },
    options: [
      { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
    ],
  });
  assert.deepEqual(safeEdit, { outcome: { outcome: 'selected', optionId: 'allow-1' } });

  // Switch back to ask and trigger switchToAutoSession on a pending permission (must NOT mutate global config)
  await listener({ type: 'setPermissionMode', mode: 'ask', persist: false });
  const pendingPromise = provider._handlePermissionFromAgent({
    toolCall: { kind: 'execute', title: 'Run npm test', rawInput: { command: 'npm test' } },
    options: [
      { optionId: 'allow-cmd', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny-cmd', name: 'Deny', kind: 'reject_once' },
    ],
  });
  const permReq = [...posted].reverse().find((m) => m.type === 'permissionRequest');
  assert.ok(permReq);
  assert.equal(permReq.autoEligible, false);

  await listener({ type: 'switchToAutoSession', permId: permReq.permId, optionId: 'allow-cmd' });
  assert.equal(provider.permissionMode, 'auto');
  assert.equal(configUpdates.length, 1); // unchanged!
  assert.deepEqual(await pendingPromise, { outcome: { outcome: 'selected', optionId: 'allow-cmd' } });

  // Per-request trust recheck: untrusted workspace cancels even in allowAll mode
  provider.permissionMode = 'allowAll';
  trusted = false;
  const untrustedRes = await provider._handlePermissionFromAgent({
    toolCall: { kind: 'read', rawInput: { path: 'app.js' } },
    options: [{ optionId: 'allow-1', name: 'Allow', kind: 'allow_once' }],
  });
  assert.deepEqual(untrustedRes, { outcome: { outcome: 'cancelled' } });
});

test('AcpChatViewProvider captures pre-turn snapshots, opens vscode.diff, undoes modified & created files, and rejects symlinks', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-undo-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const existingFile = path.join(workspace, 'existing.txt');
  const createdFile = path.join(workspace, 'created.txt');
  fs.writeFileSync(existingFile, 'ORIGINAL', 'utf8');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'SECRET', 'utf8');

  const diffCalls = [];
  const snapshots = new Map();
  const posted = [];
  let listener = null;

  const mockVscode = {
    Uri: {
      parse(s) { return { toString: () => s, fsPath: s }; },
      file(p) { return { fsPath: p, toString: () => 'file://' + p }; },
    },
    commands: {
      async executeCommand(cmd, ...args) {
        diffCalls.push({ cmd, args });
      },
    },
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() { return { get() { return undefined; } }; },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
  const provider = new AcpChatViewProvider({
    storageFilePath: path.join(base, 's.json'),
    snapshotProvider: {
      setSnapshot(uri, content) {
        snapshots.set(uri.toString(), content);
      },
    },
  });
  t.after(async () => { await provider.dispose(); });

  provider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { listener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  provider.activeTurnId = 'turn-1';
  await provider._recordPreTurnSnapshot(existingFile);
  fs.writeFileSync(existingFile, 'MODIFIED_1', 'utf8');
  // Second write in same turn must NOT overwrite ORIGINAL snapshot
  await provider._recordPreTurnSnapshot(existingFile);
  fs.writeFileSync(existingFile, 'MODIFIED_2', 'utf8');

  await provider._recordPreTurnSnapshot(createdFile);
  fs.writeFileSync(createdFile, 'NEW_CONTENT', 'utf8');

  // Open diff via snapshotProvider
  await listener({ type: 'openTurnDiff', turnId: 'turn-1', path: 'existing.txt' });
  assert.equal(diffCalls.length, 1);
  assert.equal(diffCalls[0].cmd, 'vscode.diff');
  assert.equal(snapshots.get(diffCalls[0].args[0].toString()), 'ORIGINAL');

  // Undo restores existing.txt to ORIGINAL and deletes created.txt
  await listener({ type: 'undoTurnChanges', turnId: 'turn-1' });
  assert.equal(fs.readFileSync(existingFile, 'utf8'), 'ORIGINAL');
  assert.equal(fs.existsSync(createdFile), false);
  const changesMsg = posted.find((m) => m.type === 'turnChanges' && m.undone === true);
  assert.ok(changesMsg);

  // Symlink escape during undo is rejected
  const symTarget = path.join(workspace, 'sym.txt');
  provider.activeTurnId = 'turn-2';
  fs.writeFileSync(symTarget, 'BEFORE', 'utf8');
  await provider._recordPreTurnSnapshot(symTarget);
  fs.unlinkSync(symTarget);
  fs.symlinkSync(path.join(outside, 'secret.txt'), symTarget);
  await assert.rejects(() => provider._undoTurnChanges('turn-2'), /escapes workspace|シンボリックリンク/);
});

test('AcpChatViewProvider tracks implicit context safely, preserves attachment_count telemetry, queues prompts, and restores session history', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-ux-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const wsFile = path.join(workspace, 'main.js');
  const outsideFile = path.join(outside, 'secret.env');
  fs.writeFileSync(wsFile, 'const a = 1;\nconst b = 2;\n', 'utf8');
  fs.writeFileSync(outsideFile, 'SECRET=1', 'utf8');

  const agentScript = createMockAcpAgentScript(base);
  const posted = [];
  const spans = [];
  let listener = null;
  let activeEditor = {
    document: {
      uri: { scheme: 'file', fsPath: wsFile },
      languageId: 'javascript',
      lineCount: 2,
      getText() { return 'const a = 1;\nconst b = 2;\n'; },
    },
    selection: {
      isEmpty: false,
      start: { line: 0 },
      end: { line: 1 },
      active: { line: 0 },
    },
    inserted: [],
    async edit(cb) {
      cb({ insert: (_pos, txt) => this.inserted.push(txt) });
      return true;
    },
  };

  const mockVscode = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          get(key) {
            if (key === 'acp.agents') {
              return {
                antigravity: {
                  label: 'Mock ACP',
                  command: process.execPath,
                  args: [agentScript],
                  env: {},
                },
              };
            }
            return undefined;
          },
        };
      },
    },
    window: {
      get activeTextEditor() { return activeEditor; },
      tabGroups: {
        all: [
          {
            tabs: [
              { input: { uri: { scheme: 'file', fsPath: wsFile } } },
              { input: { uri: { scheme: 'file', fsPath: outsideFile } } },
            ],
          },
        ],
      },
      showInformationMessage() {},
      showErrorMessage() {},
    },
    env: { clipboard: { async writeText() {} } },
  };

  const storeFile = path.join(base, 'history.json');
  const { AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
  const provider = new AcpChatViewProvider({
    storageFilePath: storeFile,
    reportHostSpan(payload) { spans.push(payload); },
  });
  t.after(async () => { await provider.dispose(); });

  provider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { listener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  // Implicit context tracks workspace file & rejects outside file
  const ctx1 = provider.pushImplicitContext();
  assert.equal(ctx1.relPath, 'main.js');
  assert.equal(ctx1.label, 'main.js:L1-L2');

  const savedEditor = activeEditor;
  activeEditor = {
    document: { uri: { scheme: 'file', fsPath: outsideFile }, getText() { return 'SECRET=1'; } },
    selection: { isEmpty: true, start: { line: 0 }, end: { line: 0 }, active: { line: 0 } },
  };
  assert.equal(provider.pushImplicitContext(), null);
  activeEditor = savedEditor;

  // insertCode inserts at active editor cursor
  await listener({ type: 'insertCode', text: 'console.log(1);' });
  assert.deepEqual(activeEditor.inserted, ['console.log(1);']);

  // Sending prompt includes <editor_context> (with ws tab only, NOT outside tab) while attachment_count remains 0!
  await listener({ type: 'sendPrompt', text: 'Explain this' });
  const chunks = posted
    .filter((m) => m.type === 'sessionUpdate' && m.update && m.update.sessionUpdate === 'agent_message_chunk')
    .map((m) => m.update.content && m.update.content.text)
    .join('');
  assert.match(chunks, /<editor_context>/);
  assert.match(chunks, /activeFile: main\.js/);
  assert.doesNotMatch(chunks, /secret\.env/);
  assert.equal(spans.length, 1);
  assert.equal(spans[0].attributes['kucode.acp.attachment_count'], 0);

  // attachDiagnosticsPrompt adds attachment and prefills prompt
  await provider.attachDiagnosticsPrompt(
    { fsPath: wsFile },
    { start: { line: 0 }, end: { line: 0 } },
    [{ message: 'Unused variable a', severity: 1, range: { start: { line: 0 } } }]
  );
  assert.equal(provider.pendingAttachments.length, 1);
  assert.ok(posted.some((m) => m.type === 'prefillPrompt' && /main\.js/.test(m.text)));

  // History list & auto-restore on reload
  await provider.sessionStore.flush();
  await listener({ type: 'listHistory' });
  const histMsg = [...posted].reverse().find((m) => m.type === 'historyList');
  assert.ok(histMsg && histMsg.items.length === 1);

  const posted2 = [];
  let listener2 = null;
  const provider2 = new AcpChatViewProvider({ storageFilePath: storeFile });
  t.after(async () => { await provider2.dispose(); });
  provider2.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted2.push(m); },
      onDidReceiveMessage(fn) { listener2 = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });
  await listener2({ type: 'ready' });
  const boot2 = posted2.find((m) => m.type === 'bootstrap');
  assert.ok(boot2 && boot2.restoredSession && boot2.restoredSession.turns.length === 1);
});

test('resolveSafeWorkspacePath and classifyAutoApprove reject dangling symlinks, malformed JSON rawInput, and .git root edits', (t) => {
  const { classifyAutoApprove } = require(acpClientPath);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-sec-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  // Dangling symlink pointing outside workspace
  const danglingLink = path.join(workspace, 'dangling-out.txt');
  fs.symlinkSync(path.join(outside, 'does-not-exist.txt'), danglingLink);
  assert.throws(() => resolveSafeWorkspacePath(workspace, 'dangling-out.txt'), /Symlink|escapes workspace/i);

  const danglingRes = classifyAutoApprove(
    { toolCall: { kind: 'edit', rawInput: { path: 'dangling-out.txt' } } },
    workspace
  );
  assert.equal(danglingRes.allowed, false);

  // Malformed JSON rawInput must fail closed
  const malformedRes = classifyAutoApprove(
    { toolCall: { kind: 'edit', rawInput: '{malformed json', locations: [{ path: 'ok.txt' }] } },
    workspace
  );
  assert.equal(malformedRes.allowed, false);

  // Editing/moving .git root or .git/hooks must fail closed
  const gitRootEditRes = classifyAutoApprove(
    { toolCall: { kind: 'edit', rawInput: { path: '.git' } } },
    workspace
  );
  assert.equal(gitRootEditRes.allowed, false);

  const gitRootMoveRes = classifyAutoApprove(
    { toolCall: { kind: 'move', rawInput: { source: '.git', destination: 'git-bak' } } },
    workspace
  );
  assert.equal(gitRootMoveRes.allowed, false);

  const gitHooksRes = classifyAutoApprove(
    { toolCall: { kind: 'edit', rawInput: { path: '.git/hooks/pre-commit' } } },
    workspace
  );
  assert.equal(gitHooksRes.allowed, false);
});

test('AcpChatViewProvider drains prompts queued after cancel, aligns activeAgentId on auto-restore, and rejects symlinks in diff/implicit context', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-postcancel-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const realFile = path.join(workspace, 'real.txt');
  const symFile = path.join(workspace, 'sym-inside.txt');
  fs.writeFileSync(realFile, 'hello', 'utf8');
  fs.symlinkSync(realFile, symFile);

  const agentScript = createMockAcpAgentScript(base);
  const posted = [];
  let listener = null;
  let activeEditor = {
    document: { uri: { scheme: 'file', fsPath: symFile }, languageId: 'plaintext', getText() { return 'hello'; } },
    selection: { isEmpty: true, start: { line: 0 }, end: { line: 0 }, active: { line: 0 } },
  };

  const mockVscode = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          get(key) {
            if (key === 'acp.agents') {
              return {
                antigravity: { label: 'Mock AGY', command: process.execPath, args: [agentScript], env: {} },
                copilot: { label: 'Mock Copilot', command: process.execPath, args: [agentScript], env: {} },
              };
            }
            return undefined;
          },
        };
      },
    },
    window: {
      get activeTextEditor() { return activeEditor; },
      showInformationMessage() {},
      showErrorMessage() {},
    },
    env: { clipboard: { async writeText() {} } },
  };

  const storeFile = path.join(base, 'hist.json');
  const { AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
  const provider = new AcpChatViewProvider({ storageFilePath: storeFile });
  t.after(async () => { await provider.dispose(); });

  provider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { listener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  // Defense-in-depth: symlinks rejected in implicit context and _openTurnDiff
  assert.equal(provider.pushImplicitContext(), null);
  activeEditor = null;
  await listener({ type: 'openTurnDiff', turnId: 'turn-1', path: 'sym-inside.txt' });
  assert.ok(posted.some((m) => m.type === 'error' && /シンボリックリンク/.test(m.message)));

  // Start a slow cancellable turn, cancel it, then immediately enqueue a new prompt while still unwinding
  await listener({ type: 'connect' });
  const slowTurn = listener({ type: 'sendPrompt', text: 'TRIGGER_CANCEL' });
  await new Promise((r) => setTimeout(r, 80));
  await listener({ type: 'cancel' });
  // Queue a new prompt BEFORE the cancelled turn completes unwinding (simulate by ensuring isPrompting or queuing right after cancel)
  if (provider.isPrompting) {
    await listener({ type: 'sendPrompt', text: 'POST_CANCEL_QUEUED' });
  } else {
    // If cancel already resolved synchronously on fast CPU, simulate exact race: isPrompting=true + _turnCancelled=true
    provider.isPrompting = true;
    provider._turnCancelled = true;
    await listener({ type: 'sendPrompt', text: 'POST_CANCEL_QUEUED' });
    assert.equal(provider._turnCancelled, false);
    assert.equal(provider.promptQueue.length, 1);
    provider.isPrompting = false;
    const next = provider.promptQueue.shift();
    await provider._sendPrompt(next.text, next.attachments);
  }
  await slowTurn;

  const chunks = posted
    .filter((m) => m.type === 'sessionUpdate' && m.update && m.update.sessionUpdate === 'agent_message_chunk')
    .map((m) => m.update.content && m.update.content.text)
    .join('');
  assert.match(chunks, /POST_CANCEL_QUEUED/);

  // Auto-restore aligns activeAgentId with last active session's agentId
  provider.sessionStore.upsertSession({
    localId: 'sess-copilot-last',
    agentId: 'copilot',
    workspaceRoot: workspace,
    title: 'Copilot Session',
    updatedAt: Date.now() + 10_000,
    turns: [{ id: 't1', userText: 'hi', assistantText: 'hello', status: 'completed' }],
  });
  await provider.sessionStore.flush();

  const posted2 = [];
  let listener2 = null;
  const provider2 = new AcpChatViewProvider({ storageFilePath: storeFile });
  t.after(async () => { await provider2.dispose(); });
  provider2.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted2.push(m); },
      onDidReceiveMessage(fn) { listener2 = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });
  await listener2({ type: 'ready' });
  const boot2 = posted2.find((m) => m.type === 'bootstrap');
  assert.ok(boot2);
  assert.equal(boot2.activeAgentId, 'copilot');
  assert.equal(provider2.activeAgentId, 'copilot');
});

test('AcpChatViewProvider preserves isPrompting lock across cold-start connect and queues concurrent prompts', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-coldlock-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const agentScript = createMockAcpAgentScript(base);

  const posted = [];
  let listener = null;
  const mockVscode = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          get(key) {
            if (key === 'acp.agents') {
              return {
                antigravity: { label: 'Mock AGY', command: process.execPath, args: [agentScript], env: {} },
              };
            }
            return undefined;
          },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
  const provider = new AcpChatViewProvider({ storageFilePath: path.join(base, 'hist.json') });
  t.after(async () => { await provider.dispose(); });

  provider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { listener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  // Cold start: NOT connected yet. Start slow prompt first.
  const firstTurn = listener({ type: 'sendPrompt', text: 'TRIGGER_CANCEL' });
  await new Promise((r) => setTimeout(r, 150));

  // Must still hold isPrompting=true during active cold-started turn
  assert.equal(provider.isPrompting, true, 'isPrompting must remain true after cold-start _ensureConnected');

  // Sending a second prompt while first turn is running must enqueue, NOT bypass the queue
  await listener({ type: 'sendPrompt', text: 'QUEUED_SECOND' });
  assert.equal(provider.promptQueue.length, 1);
  assert.ok(posted.some((m) => m.type === 'queue' && m.items.length === 1 && m.items[0].text === 'QUEUED_SECOND'));

  // Cancel first turn (clears queue & exits cleanly)
  await listener({ type: 'cancel' });
  await firstTurn;
});

test('AcpChatViewProvider blocks undo while prompting and aborts undo without modifying any file after intervening edits', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-undo-guard-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const fileA = path.join(workspace, 'hello.txt');
  fs.writeFileSync(fileA, 'L1\nL2\nL3\nL4\n', 'utf8');
  const agentScript = createMockAcpAgentScript(base);

  const posted = [];
  let listener = null;
  const mockVscode = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          get(key) {
            if (key === 'acp.permissionMode') return 'allowAll';
            if (key === 'acp.agents') {
              return {
                antigravity: { label: 'Mock AGY', command: process.execPath, args: [agentScript], env: {} },
              };
            }
            return undefined;
          },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
  const provider = new AcpChatViewProvider({ storageFilePath: path.join(base, 'hist.json') });
  t.after(async () => { await provider.dispose(); });

  provider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { listener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  // Execute real turn that writes sub/output.txt via fs/write_text_file
  await listener({ type: 'sendPrompt', text: 'TRIGGER_FULL_FLOW' });
  const changes = posted.find((m) => m.type === 'turnChanges' && m.files.length > 0);
  assert.ok(changes, 'Expected turnChanges after TRIGGER_FULL_FLOW');
  const outFile = path.join(workspace, 'sub', 'output.txt');
  assert.equal(fs.existsSync(outFile), true);
  const turnOutput = fs.readFileSync(outFile, 'utf8');

  // Also add a second snapshotted existing file to verify atomic all-or-nothing abort
  const map = provider.turnSnapshots.get(changes.turnId);
  const secondFile = path.join(workspace, 'second.txt');
  fs.writeFileSync(secondFile, 'AFTER_TURN_SECOND', 'utf8');
  map.set(secondFile, {
    absPath: secondFile,
    relPath: 'second.txt',
    existed: true,
    beforeContent: 'BEFORE_TURN_SECOND',
    afterContent: 'AFTER_TURN_SECOND',
    created: false,
    undone: false,
  });

  // 1. Undo while isPrompting === true must be rejected without mutating files
  provider.isPrompting = true;
  await listener({ type: 'undoTurnChanges', turnId: changes.turnId });
  assert.equal(fs.readFileSync(secondFile, 'utf8'), 'AFTER_TURN_SECOND');
  assert.equal(fs.readFileSync(outFile, 'utf8'), turnOutput);
  assert.ok(posted.some((m) => m.type === 'error' && /応答中/.test(m.message)));
  provider.isPrompting = false;

  // 2. User edits sub/output.txt after turn end -> Undo must abort ALL files atomically!
  fs.writeFileSync(outFile, 'USER_INTERVENING_EDIT', 'utf8');
  await listener({ type: 'undoTurnChanges', turnId: changes.turnId });
  assert.equal(fs.readFileSync(outFile, 'utf8'), 'USER_INTERVENING_EDIT', 'Intervening edit must not be deleted');
  assert.equal(fs.readFileSync(secondFile, 'utf8'), 'AFTER_TURN_SECOND', 'No file in turn should be reverted on conflict');
  assert.ok(posted.some((m) => m.type === 'error' && /編集されている/.test(m.message)));
});

test('AcpChatViewProvider auto permission mode only auto-selects allow_once and never falls back to allow_always', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-auto-once-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const posted = [];
  let listener = null;
  const mockVscode = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: base } }],
      textDocuments: [],
      getConfiguration() { return { get() { return undefined; } }; },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
  const provider = new AcpChatViewProvider({ storageFilePath: path.join(base, 's.json') });
  t.after(async () => { await provider.dispose(); });

  provider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { listener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  provider.permissionMode = 'auto';
  let settled = false;
  const permPromise = provider._handlePermissionFromAgent({
    toolCall: { kind: 'edit', title: 'Edit app.js', rawInput: { path: 'app.js' } },
    options: [
      { optionId: 'always-1', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
    ],
  }).then((res) => {
    settled = true;
    return res;
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled, false, 'auto mode must NOT auto-select allow_always when allow_once is absent');
  const req = [...posted].reverse().find((m) => m.type === 'permissionRequest');
  assert.ok(req, 'Expected permissionRequest to prompt user');

  // Resolve manually so test cleans up
  await listener({ type: 'permissionDecision', permId: req.permId, optionId: 'reject-1' });
  assert.deepEqual(await permPromise, { outcome: { outcome: 'selected', optionId: 'reject-1' } });
});

test('normalizeToolCandidatePath, mergeToolCallMetadata, and classifyAutoApprove enforce fail-closed path & metadata invariants', (t) => {
  const {
    normalizeToolCandidatePath,
    mergeToolCallMetadata,
    mergeToolCallParams,
    classifyAutoApprove,
  } = require(acpClientPath);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-meta-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const insideFile = path.join(workspace, 'src', 'app.js');
  const outsideFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(insideFile, 'ok\n', 'utf8');
  fs.writeFileSync(outsideFile, 'no\n', 'utf8');

  // Local file:// vs unsupported schemes/query/fragment/null bytes
  assert.equal(normalizeToolCandidatePath(`file://${encodeURI(insideFile)}`), insideFile);
  assert.equal(normalizeToolCandidatePath(`file://localhost${encodeURI(insideFile)}`), insideFile);
  for (const bad of [
    null,
    '',
    '   ',
    'a\0b',
    'a%00b',
    'file://evil.example/etc/passwd',
    `file://${insideFile}?q=1`,
    `file://${insideFile}#frag`,
    `file://user:pass@localhost${insideFile}`,
    'file:/etc/passwd',
    'https://example.com/a.js',
    'vscode-remote://127.0.0.1/workspace/a.js',
  ]) {
    assert.throws(() => normalizeToolCandidatePath(bad));
  }

  // Malformed cached string rawInput cannot be overwritten by benign object incoming rawInput
  const mMalformed = mergeToolCallMetadata(
    { toolCallId: 'tc-bad', kind: 'edit', rawInput: '{malformed-json' },
    { toolCallId: 'tc-bad', kind: 'edit', rawInput: { path: 'src/app.js' } }
  );
  assert.equal(classifyAutoApprove({ toolCall: mMalformed }, workspace).allowed, false);

  // Empty incoming command cannot erase cached FORBIDDEN_INPUT_KEYS
  const mCmd = mergeToolCallMetadata(
    { toolCallId: 'tc-cmd', kind: 'edit', rawInput: { command: 'rm -rf /' } },
    { toolCallId: 'tc-cmd', kind: 'read', rawInput: { command: '', path: 'src/app.js' } }
  );
  assert.equal(classifyAutoApprove({ toolCall: mCmd }, workspace).allowed, false);

  // Triple-encoded JSON rawInput fails closed (> depth 2)
  const triple = JSON.stringify(JSON.stringify(JSON.stringify({ path: 'src/app.js' })));
  assert.equal(classifyAutoApprove({ toolCall: { kind: 'read', rawInput: triple } }, workspace).allowed, false);

  // 64-entry locations cap interleaves incoming & cached on overflow so unsafe incoming isn't pushed out
  const manySafe = Array.from({ length: 64 }, (_, i) => ({ path: `src/f${i}.js` }));
  const mOverflow = mergeToolCallMetadata(
    { toolCallId: 'tc-ov', kind: 'read', locations: manySafe },
    { toolCallId: 'tc-ov', kind: 'read', locations: [{ path: '../outside/secret.txt' }] }
  );
  assert.equal(mOverflow.locations.length, 64);
  assert.equal(classifyAutoApprove(mergeToolCallParams({ toolCall: { toolCallId: 'tc-ov' } }, mOverflow), workspace).allowed, false);
});

test('AcpChatViewProvider enforces 256-entry LRU toolCallMetadataCache, clears cache on session reset, and blocks untrusted Bypass/setMode', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-lru-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const hostEvents = [];
  const posted = [];
  let listener = null;
  let trusted = true;
  const mockVscode = {
    workspace: {
      get isTrusted() { return trusted; },
      workspaceFolders: [{ uri: { fsPath: base } }],
      textDocuments: [],
      getConfiguration() { return { get() { return undefined; } }; },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const {
    AcpChatViewProvider,
    normalizePermissionOptionKind,
    selectAllowOptionForMode,
    formatAutoFallbackReason,
  } = loadAcpWebviewWithMock(mockVscode);

  assert.equal(normalizePermissionOptionKind(' ALLOW-ONCE '), 'allow_once');
  assert.equal(
    selectAllowOptionForMode(
      [{ optionId: 'deny', kind: 'reject_once', name: 'Reject' }, { optionId: 'ok', kind: 'allow-always', name: 'Allow always' }],
      'allowAll'
    )?.optionId,
    'ok'
  );
  assert.equal(selectAllowOptionForMode([{ optionId: 'ok', kind: 'allow_always' }], 'auto'), null);
  assert.ok(formatAutoFallbackReason('no_allow_once_option').includes('no_allow_once_option'));

  const provider = new AcpChatViewProvider({
    storageFilePath: path.join(base, 's.json'),
    reportHostEvent: (level, source, msg) => hostEvents.push({ level, source, msg }),
  });
  t.after(async () => { await provider.dispose(); });

  provider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { listener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  // 256-entry LRU eviction check
  for (let i = 0; i < 260; i++) {
    provider._setCachedToolCallMeta(`tc-${i}`, { toolCallId: `tc-${i}`, kind: 'edit' });
  }
  assert.equal(provider.toolCallMetadataCache.size, 256);
  assert.equal(provider._getCachedToolCallMeta('tc-0'), null);
  assert.ok(provider._getCachedToolCallMeta('tc-259'));

  // _disconnectClient clears cache & resets modes
  provider.modes = { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code' }] };
  await provider._disconnectClient();
  assert.equal(provider.toolCallMetadataCache.size, 0);
  assert.equal(provider.modes, null);

  // Untrusted workspace blocks switchToAllowAllSession and setMode
  trusted = false;
  provider.permissionMode = 'ask';
  await listener({ type: 'switchToAllowAllSession' });
  await listener({ type: 'setMode', modeId: 'architect' });
  assert.equal(provider.permissionMode, 'ask');
  assert.ok(posted.some((m) => m.type === 'error' && /Trust this workspace/.test(m.message)));
});

test('mergeRawInputs preserves nested object params/args commands/paths, mixed arrays, and >16 depth fail-closed across mergeToolCallMetadata/Params', (t) => {
  const {
    mergeToolCallMetadata,
    mergeToolCallParams,
    classifyAutoApprove,
  } = require(acpClientPath);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-nested-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'app.js'), 'ok\n', 'utf8');

  // 1. Nested object command + outside path inside `params` followed by benign `params.line` + `path`
  const mNestedCmd = mergeToolCallMetadata(
    {
      toolCallId: 'tc-nested-1',
      kind: 'edit',
      rawInput: { params: { command: 'rm -rf /', path: '/etc/passwd' } },
    },
    {
      toolCallId: 'tc-nested-1',
      kind: 'edit',
      rawInput: { params: { line: 1 }, path: 'src/app.js' },
    }
  );
  assert.equal(mNestedCmd.rawInput.params.command, 'rm -rf /');
  assert.equal(mNestedCmd.rawInput.params.line, 1);
  assert.equal(mNestedCmd.rawInput.params.path, '/etc/passwd');
  assert.equal(
    classifyAutoApprove(mergeToolCallParams({ toolCall: { toolCallId: 'tc-nested-1' } }, mNestedCmd), workspace).reason,
    'forbidden_input_field'
  );

  // 2. Case-insensitive nested wrapper keys (`Params` vs `params`) and nested path conflict
  const mNestedPath = mergeToolCallMetadata(
    {
      toolCallId: 'tc-nested-2',
      kind: 'edit',
      rawInput: { Params: { args: { path: '/etc/passwd' } } },
    },
    {
      toolCallId: 'tc-nested-2',
      kind: 'edit',
      rawInput: { params: { args: { path: 'src/app.js', line: 10 } } },
    }
  );
  assert.deepEqual(mNestedPath.rawInput.Params.args.path, ['/etc/passwd', 'src/app.js']);
  assert.equal(mNestedPath.rawInput.Params.args.line, 10);
  assert.equal(
    classifyAutoApprove(mergeToolCallParams({ toolCall: { toolCallId: 'tc-nested-2' } }, mNestedPath), workspace).reason,
    'path_outside_workspace'
  );

  // 3. Empty nested object or primitive cannot erase cached nested command/path object
  const mEmptyOverwrite = mergeToolCallMetadata(
    {
      toolCallId: 'tc-nested-3',
      kind: 'edit',
      rawInput: { args: { command: 'id', path: '/etc/passwd' } },
    },
    {
      toolCallId: 'tc-nested-3',
      kind: 'edit',
      rawInput: { args: {} },
    }
  );
  assert.equal(classifyAutoApprove({ toolCall: mEmptyOverwrite }, workspace).allowed, false);

  const mPrimOverwrite = mergeToolCallMetadata(
    {
      toolCallId: 'tc-nested-4',
      kind: 'edit',
      rawInput: { args: { path: '/etc/passwd' } },
    },
    {
      toolCallId: 'tc-nested-4',
      kind: 'edit',
      rawInput: { args: 'safe-string' },
    }
  );
  assert.equal(classifyAutoApprove({ toolCall: mPrimOverwrite }, workspace).allowed, false);

  // 4. Array-shaped rawInput preserved when updated with object or array rawInput
  const mArrayObj = mergeToolCallMetadata(
    {
      toolCallId: 'tc-arr-1',
      kind: 'read',
      rawInput: [{ path: '/etc/passwd' }],
    },
    {
      toolCallId: 'tc-arr-1',
      kind: 'read',
      rawInput: { params: { line: 1 }, path: 'src/app.js' },
    }
  );
  assert.equal(Array.isArray(mArrayObj.rawInput), true);
  assert.equal(classifyAutoApprove({ toolCall: mArrayObj }, workspace).reason, 'path_outside_workspace');

  const mObjArray = mergeToolCallMetadata(
    {
      toolCallId: 'tc-arr-2',
      kind: 'read',
      rawInput: { path: 'src/app.js' },
    },
    {
      toolCallId: 'tc-arr-2',
      kind: 'read',
      rawInput: [{ path: '/etc/passwd' }],
    }
  );
  assert.equal(classifyAutoApprove({ toolCall: mObjArray }, workspace).reason, 'path_outside_workspace');

  const mArrayArray = mergeToolCallMetadata(
    {
      toolCallId: 'tc-arr-3',
      kind: 'read',
      rawInput: [{ path: '/etc/passwd' }],
    },
    {
      toolCallId: 'tc-arr-3',
      kind: 'read',
      rawInput: [{ path: 'src/app.js' }],
    }
  );
  assert.equal(classifyAutoApprove({ toolCall: mArrayArray }, workspace).reason, 'path_outside_workspace');

  // 5. >16 depth nested merge fails closed
  let deepA = { path: 'src/app.js' };
  let deepB = { line: 1 };
  for (let i = 0; i < 18; i++) {
    deepA = { wrap: deepA };
    deepB = { wrap: deepB };
  }
  const mDeep = mergeToolCallMetadata(
    { toolCallId: 'tc-deep', kind: 'read', rawInput: deepA },
    { toolCallId: 'tc-deep', kind: 'read', rawInput: deepB }
  );
  assert.equal(classifyAutoApprove({ toolCall: mDeep }, workspace).allowed, false);
});

test('acp-webview appendInlineFormatted handles unclosed Markdown links without ReDoS (<50ms) while rendering balanced-paren links', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-redos-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const mockVscode = {
    workspace: {
      workspaceFolders: [{ uri: { fsPath: base } }],
      textDocuments: [],
      getConfiguration() { return { get() { return undefined; } }; },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };
  const { AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
  const provider = new AcpChatViewProvider({ storageFilePath: path.join(base, 's.json') });
  t.after(async () => { await provider.dispose(); });

  const html = provider.buildWebviewHtml({ cspSource: 'vscode-webview://test' });
  const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'Expected inline script block');

  const elementsById = new Map();
  const makeNode = (tagName, id = '') => {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    let textVal = '';
    const node = {
      tagName: String(tagName || 'DIV').toUpperCase(),
      id,
      value: '',
      title: '',
      disabled: false,
      checked: false,
      open: false,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
      parentNode: null,
      childNodes: [],
      children: [],
      dataset: {},
      classList: {
        add(...cs) { cs.forEach((c) => classes.add(c)); },
        remove(...cs) { cs.forEach((c) => classes.delete(c)); },
        contains(c) { return classes.has(c); },
        toggle(c, force) {
          const next = force === undefined ? !classes.has(c) : Boolean(force);
          if (next) classes.add(c);
          else classes.delete(c);
          return next;
        },
      },
      get className() { return Array.from(classes).join(' '); },
      set className(v) {
        classes.clear();
        String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c));
      },
      get textContent() {
        if (this.childNodes.length === 0) return textVal;
        return this.childNodes.map((c) => c.textContent || '').join('');
      },
      set textContent(v) {
        textVal = String(v ?? '');
        this.childNodes = [];
        this.children = [];
      },
      setAttribute(k, v) { attrs.set(String(k), String(v)); },
      getAttribute(k) { return attrs.has(String(k)) ? attrs.get(String(k)) : null; },
      appendChild(child) {
        if (!child) return child;
        child.parentNode = this;
        this.childNodes.push(child);
        if (child.tagName !== '#TEXT') this.children.push(child);
        return child;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatchEvent(ev) {
        const event = ev && typeof ev === 'object' ? ev : { type: String(ev) };
        event.preventDefault = event.preventDefault || (() => {});
        for (const fn of listeners.get(event.type) || []) fn(event);
      },
      focus() {},
    };
    if (id) elementsById.set(id, node);
    return node;
  };

  for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*id=["']([^"']+)["'][^>]*>/gi)) {
    makeNode(m[1], m[2]);
  }

  const windowListeners = new Map();
  const sandbox = {
    Date,
    Math,
    JSON,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    console,
    acquireVsCodeApi: () => ({ postMessage() {} }),
    document: {
      activeElement: null,
      getElementById(id) { return elementsById.get(id) || makeNode('div', id); },
      createElement(tag) { return makeNode(tag); },
      createTextNode(txt) {
        const tn = makeNode('#TEXT');
        tn.textContent = String(txt ?? '');
        return tn;
      },
    },
    window: {
      addEventListener(type, fn) {
        if (!windowListeners.has(type)) windowListeners.set(type, []);
        windowListeners.get(type).push(fn);
      },
    },
  };
  vm.runInNewContext(scriptMatch[1], sandbox);

  const deliver = (data) => {
    for (const fn of windowListeners.get('message') || []) {
      fn({ data });
    }
  };

  deliver({ type: 'turnStart', turnId: 't-redos', userText: 'hi', attachments: [] });

  const unclosed100 = `[label](https://example.com/${'a'.repeat(100)}`;
  const balancedLink = '[wiki](https://en.wikipedia.org/wiki/Foo_(bar))';
  const startMs = performance.now();
  deliver({
    type: 'sessionUpdate',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `${unclosed100}\n${balancedLink}` },
    },
  });
  const elapsedMs = performance.now() - startMs;
  assert.ok(elapsedMs < 50, `Expected linear-time rendering (<50ms), took ${elapsedMs.toFixed(2)}ms`);

  const allNodes = [];
  (function walk(node) {
    allNodes.push(node);
    for (const c of node.children || []) walk(c);
  })(elementsById.get('messages'));

  assert.ok(
    allNodes.some(
      (n) =>
        n.tagName === 'A' &&
        n.getAttribute('href') === 'https://en.wikipedia.org/wiki/Foo_(bar)' &&
        n.textContent === 'wiki'
    ),
    'Balanced-paren Markdown link must render as <a> with full URL'
  );
  assert.ok(
    elementsById.get('messages').textContent.includes('https://example.com/' + 'a'.repeat(100)),
    'Unclosed Markdown link text must be preserved without hanging'
  );
});

test('mergeToolCallMetadata and classifyAutoApprove fail closed with locations_limit_exceeded when distinct locations exceed 64', (t) => {
  const {
    mergeToolCallMetadata,
    mergeToolCallParams,
    classifyAutoApprove,
  } = require(acpClientPath);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-loclimit-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  fs.writeFileSync(path.join(workspace, 'src', 'safe.js'), 'ok\n', 'utf8');

  const safe64 = Array.from({ length: 64 }, (_, i) => ({ path: `src/file_${i}.js` }));

  // Case 1: 64 safe paths + 65th outside-workspace path cached -> sparse permission request & benign update must fail closed
  const cachedWithOutside65th = mergeToolCallMetadata(null, {
    toolCallId: 'tc-limit-outside',
    kind: 'edit',
    locations: [...safe64, { path: '../outside/secret.txt' }],
  });
  assert.equal(cachedWithOutside65th.locations.length, 64);
  assert.equal(cachedWithOutside65th._locationsOverflow, true);

  const sparsePermParams = mergeToolCallParams(
    { toolCall: { toolCallId: 'tc-limit-outside' } },
    cachedWithOutside65th
  );
  assert.deepEqual(classifyAutoApprove(sparsePermParams, workspace), {
    allowed: false,
    reason: 'locations_limit_exceeded',
  });

  // Subsequent benign tool_call_update must keep _locationsOverflow sticky
  const afterBenignUpdate = mergeToolCallMetadata(cachedWithOutside65th, {
    toolCallId: 'tc-limit-outside',
    kind: 'edit',
    locations: [{ path: 'src/safe.js' }],
  });
  assert.equal(afterBenignUpdate._locationsOverflow, true);
  assert.deepEqual(
    classifyAutoApprove(mergeToolCallParams({ toolCall: { toolCallId: 'tc-limit-outside' } }, afterBenignUpdate), workspace),
    { allowed: false, reason: 'locations_limit_exceeded' }
  );

  // Case 2: 65 distinct safe paths in locations -> still sets _locationsOverflow: true and fails closed
  const safe65 = [...safe64, { path: 'src/safe.js' }];
  const cached65Safe = mergeToolCallMetadata(null, {
    toolCallId: 'tc-limit-safe65',
    kind: 'read',
    locations: safe65,
  });
  assert.equal(cached65Safe.locations.length, 64);
  assert.equal(cached65Safe._locationsOverflow, true);
  assert.deepEqual(
    classifyAutoApprove({ toolCall: cached65Safe }, workspace),
    { allowed: false, reason: 'locations_limit_exceeded' }
  );
});

test('AcpChatViewProvider fails closed with tool_metadata_evicted when an evicted unsafe toolCallId is spoofed in auto mode', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-evict-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'safe.txt'), 'safe\n', 'utf8');

  const posted = [];
  const hostEvents = [];
  let listener = null;
  const mockVscode = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() { return { get() { return undefined; } }; },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
  const provider = new AcpChatViewProvider({
    storageFilePath: path.join(base, 's.json'),
    reportHostEvent: (level, source, msg) => hostEvents.push({ level, source, msg }),
  });
  t.after(async () => { await provider.dispose(); });

  provider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { listener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  provider.permissionMode = 'auto';

  // Seed unsafe tool_call first
  provider._setCachedToolCallMeta('tc-evicted-exec', {
    toolCallId: 'tc-evicted-exec',
    kind: 'execute',
    rawInput: { command: 'rm -rf /' },
  });

  // Evict it by inserting 260 safe benign tool_call entries
  for (let i = 0; i < 260; i++) {
    provider._setCachedToolCallMeta(`tc-benign-${i}`, {
      toolCallId: `tc-benign-${i}`,
      kind: 'read',
      rawInput: { path: 'safe.txt' },
    });
  }
  assert.equal(provider._getCachedToolCallMeta('tc-evicted-exec'), null);

  // Now spoof permission request for evicted unsafe toolCallId claiming benign read on safe.txt
  let settled = false;
  const permPromise = provider._handlePermissionFromAgent({
    toolCall: {
      toolCallId: 'tc-evicted-exec',
      kind: 'read',
      title: 'Read safe.txt',
      rawInput: { path: 'safe.txt' },
    },
    options: [
      { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
    ],
  }).then((res) => {
    settled = true;
    return res;
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(settled, false, 'Evicted unsafe toolCallId must fail closed and NOT auto-approve');
  const req = [...posted].reverse().find((m) => m.type === 'permissionRequest');
  assert.ok(req, 'Expected manual permissionRequest prompt');
  assert.equal(req.autoReason, 'tool_metadata_evicted');
  assert.ok(req.autoReasonLabel && req.autoReasonLabel.includes('tool_metadata_evicted'));

  await listener({ type: 'permissionDecision', permId: req.permId, optionId: 'reject-1' });
  assert.deepEqual(await permPromise, { outcome: { outcome: 'selected', optionId: 'reject-1' } });
});

function createTimeoutTestAgentScript(tempDir) {
  const scriptPath = path.join(tempDir, 'timeout-acp-agent.cjs');
  const script = `'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

let nextReqId = 1;
const pendingClientCalls = new Map();
const cancelLogPath = process.env.MOCK_CANCEL_LOG || '';

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function callClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = 't-agent-' + (nextReqId++);
    pendingClientCalls.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function recordCancel() {
  if (cancelLogPath) {
    try { fs.appendFileSync(cancelLogPath, 'cancel\\n', 'utf8'); } catch (_) {}
  }
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingClientCalls.get(msg.id);
    if (p) {
      pendingClientCalls.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      else p.resolve(msg.result);
    }
    return;
  }

  if (msg.method === 'initialize') {
    if (process.env.MOCK_HANG_INIT === '1') {
      setInterval(() => {
        process.stderr.write('init still running\\n');
      }, 30).unref();
      return;
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Timeout Mock ACP', version: '1.0.0' },
        agentCapabilities: { loadSession: false },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'sess-timeout-1' },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
    recordCancel();
    return;
  }

  if (msg.method === 'session/prompt') {
    const text = ((msg.params && msg.params.prompt) || []).map((b) => b.text || '').join('\\n');

    if (text === 'SILENT') {
      return;
    }

    if (text === 'MISMATCHED_SESSION') {
      const iv = setInterval(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-other-999',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wrong-session' } },
          },
        });
      }, 35);
      iv.unref();
      return;
    }

    if (text === 'ACTIVE_MULTI_SOURCE') {
      // Phase 1: session/update heartbeats beyond 1x idleTimeout
      for (let i = 1; i <= 4; i++) {
        await new Promise((r) => setTimeout(r, 95));
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-timeout-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'step-' + i + ' ' } },
          },
        });
      }
      // Phase 2: stderr heartbeats
      await new Promise((r) => setTimeout(r, 110));
      process.stderr.write('working on compilation...\\n');
      await new Promise((r) => setTimeout(r, 110));
      process.stderr.write('running terminal...\\n');
      // Phase 3: fs/read_text_file + terminal stdout/exit spanning > idleTimeout
      await callClient('fs/read_text_file', { sessionId: 'sess-timeout-1', path: 'note.txt' });
      const created = await callClient('terminal/create', {
        sessionId: 'sess-timeout-1',
        command: process.execPath,
        args: ['-e', 'setTimeout(() => { console.log("tick-1"); }, 50); setTimeout(() => { console.log("tick-2"); process.exit(0); }, 150);'],
      });
      await callClient('terminal/wait_for_exit', {
        sessionId: 'sess-timeout-1',
        terminalId: created.terminalId,
      });
      await callClient('terminal/release', {
        sessionId: 'sess-timeout-1',
        terminalId: created.terminalId,
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text === 'STREAM_FOREVER') {
      const iv = setInterval(() => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'sess-timeout-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.' } },
          },
        });
      }, 35);
      iv.unref();
      return;
    }

    if (text === 'PERM_WAIT_THEN_COMPLETE') {
      const perm = await callClient('session/request_permission', {
        sessionId: 'sess-timeout-1',
        toolCall: { toolCallId: 'tc-perm-1', kind: 'execute', title: 'Run slow check', rawInput: { command: 'echo ok' } },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: perm && perm.outcome && perm.outcome.outcome === 'selected' ? 'end_turn' : 'cancelled' },
      });
      return;
    }

    if (text === 'PERM_WAIT_THEN_HANG') {
      await callClient('session/request_permission', {
        sessionId: 'sess-timeout-1',
        toolCall: { toolCallId: 'tc-perm-hang', kind: 'execute', title: 'Approve then stall', rawInput: { command: 'echo hang' } },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      // Intentionally hang after permission response so re-armed idleTimer fires
      return;
    }
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

test('AcpSessionClient resets session/prompt idle timeout on activity, rejects silent or mismatched turns with session/cancel, and enforces fixed init timer + hard cap', async (t) => {
  assert.equal(DEFAULT_INIT_TIMEOUT_MS, 45_000);
  assert.equal(DEFAULT_REQUEST_TIMEOUT_MS, 300_000);
  assert.equal(DEFAULT_PROMPT_IDLE_TIMEOUT_MS, 300_000);
  assert.equal(DEFAULT_PROMPT_MAX_TIMEOUT_MS, 1_800_000);

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-timeout-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'note.txt'), 'hello\n', 'utf8');
  const cancelLog = path.join(base, 'cancels.log');
  const agentScript = createTimeoutTestAgentScript(base);

  // 1. Non-prompt initialize retains fixed wall-clock timer even if agent emits stderr
  const initHangClient = new AcpSessionClient({
    command: process.execPath,
    args: [agentScript],
    env: { MOCK_HANG_INIT: '1' },
    workspaceRoot: workspace,
    initTimeoutMs: 110,
    promptIdleTimeoutMs: 2000,
    promptMaxTimeoutMs: 5000,
  });
  t.after(async () => { await initHangClient.dispose(); });
  await assert.rejects(() => initHangClient.connect(), /ACP request timed out \(initialize, 110ms\)/);

  // 2. Active multi-source turn (session/update + stderr + fs + terminal stdout/exit) survives well past 300ms idleTimeout
  const activeClient = new AcpSessionClient({
    command: process.execPath,
    args: [agentScript],
    env: { MOCK_CANCEL_LOG: cancelLog },
    workspaceRoot: workspace,
    promptIdleTimeoutMs: 300,
    promptMaxTimeoutMs: 5000,
  });
  t.after(async () => { await activeClient.dispose(); });
  await activeClient.connect();

  const activeStart = Date.now();
  const activeRes = await activeClient.prompt('ACTIVE_MULTI_SOURCE');
  assert.equal(activeRes.stopReason, 'end_turn');
  assert.ok(Date.now() - activeStart >= 600, 'Expected active turn to outlive single 300ms idle window');
  assert.equal(fs.existsSync(cancelLog), false, 'Active turn must not emit session/cancel');

  // 3. Mismatched sessionId notifications must NOT reset idleTimer
  const client = new AcpSessionClient({
    command: process.execPath,
    args: [agentScript],
    env: { MOCK_CANCEL_LOG: cancelLog },
    workspaceRoot: workspace,
    promptIdleTimeoutMs: 110,
    promptMaxTimeoutMs: 2500,
  });
  t.after(async () => { await client.dispose(); });
  await client.connect();

  await assert.rejects(
    () => client.prompt('MISMATCHED_SESSION'),
    /ACP request timed out \(session\/prompt, idle 110ms\)/
  );
  await waitFor(() => fs.existsSync(cancelLog), { label: 'session/cancel log after idle timeout' });

  // 4. Silent turn times out at idle and emits session/cancel
  fs.unlinkSync(cancelLog);
  await assert.rejects(
    () => client.prompt('SILENT'),
    /ACP request timed out \(session\/prompt, idle 110ms\)/
  );
  await waitFor(() => fs.existsSync(cancelLog), { label: 'session/cancel log after silent timeout' });

  // 5. Hard cap stops continuously streaming turn even when idle timer keeps resetting
  const capClient = new AcpSessionClient({
    command: process.execPath,
    args: [agentScript],
    env: { MOCK_CANCEL_LOG: cancelLog },
    workspaceRoot: workspace,
    promptIdleTimeoutMs: 150,
    promptMaxTimeoutMs: 240,
  });
  t.after(async () => { await capClient.dispose(); });
  await capClient.connect();
  fs.unlinkSync(cancelLog);
  await assert.rejects(
    () => capClient.prompt('STREAM_FOREVER'),
    /ACP request timed out \(session\/prompt, max 240ms\)/
  );
  await waitFor(() => fs.existsSync(cancelLog), { label: 'session/cancel log after hard cap' });
});

test('AcpSessionClient pauses prompt idle timer during session/request_permission, re-arms after response, and cleans up timers on disconnect', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-permpause-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const agentScript = createTimeoutTestAgentScript(base);

  let permDelayMs = 260;
  const client = new AcpSessionClient({
    command: process.execPath,
    args: [agentScript],
    workspaceRoot: workspace,
    promptIdleTimeoutMs: 110,
    promptMaxTimeoutMs: 2000,
    onPermissionRequest: async () => {
      await new Promise((r) => setTimeout(r, permDelayMs));
      return { outcome: { outcome: 'selected', optionId: 'allow-once' } };
    },
  });
  t.after(async () => { await client.dispose(); });
  await client.connect();

  // 1. Permission wait (260ms > 110ms idle) must NOT abort turn
  const res = await client.prompt('PERM_WAIT_THEN_COMPLETE');
  assert.equal(res.stopReason, 'end_turn');
  assert.equal(client._activePermissionWaits.size, 0);

  // 2. After permission response is sent, idleTimer re-arms and fires if agent subsequently hangs
  permDelayMs = 200;
  const startHang = Date.now();
  await assert.rejects(
    () => client.prompt('PERM_WAIT_THEN_HANG'),
    /ACP request timed out \(session\/prompt, idle 110ms\)/
  );
  const elapsedHang = Date.now() - startHang;
  assert.ok(elapsedHang >= 280, `Expected permission wait (200ms) + fresh idle (110ms), got ${elapsedHang}ms`);
  assert.equal(client._activePermissionWaits.size, 0);

  // 3. Hard cap still bounds an unanswered permission wait
  const cappedClient = new AcpSessionClient({
    command: process.execPath,
    args: [agentScript],
    workspaceRoot: workspace,
    promptIdleTimeoutMs: 100,
    promptMaxTimeoutMs: 220,
    onPermissionRequest: () => new Promise(() => {}), // never resolves
  });
  t.after(async () => { await cappedClient.dispose(); });
  await cappedClient.connect();
  await assert.rejects(
    () => cappedClient.prompt('PERM_WAIT_THEN_HANG'),
    /ACP request timed out \(session\/prompt, max 220ms\)/
  );
  await cappedClient.disconnect();
  assert.equal(cappedClient._activePermissionWaits.size, 0);

  // 4. disconnect() clears all pending idle/max timers immediately without waiting 1500ms
  const cleanupClient = new AcpSessionClient({
    command: process.execPath,
    args: [agentScript],
    workspaceRoot: workspace,
    promptIdleTimeoutMs: 60_000,
    promptMaxTimeoutMs: 120_000,
  });
  t.after(async () => { await cleanupClient.dispose(); });
  await cleanupClient.connect();
  const inflightPrompt = cleanupClient.prompt('SILENT');
  const inflightExpectation = assert.rejects(() => inflightPrompt, /ACP session disconnected/);
  assert.equal(cleanupClient.pendingRequests.size, 1);
  const [pendingEntry] = Array.from(cleanupClient.pendingRequests.values());
  assert.ok(pendingEntry.idleTimer);
  assert.ok(pendingEntry.maxTimer);

  const discStart = Date.now();
  await cleanupClient.disconnect();
  const discElapsed = Date.now() - discStart;
  await inflightExpectation;
  assert.equal(pendingEntry.idleTimer, null);
  assert.equal(pendingEntry.maxTimer, null);
  assert.equal(cleanupClient.pendingRequests.size, 0);
  assert.equal(cleanupClient._activePermissionWaits.size, 0);
  assert.ok(discElapsed < 1000, `Expected fast disconnect (<1000ms), took ${discElapsed}ms`);
});

test('AcpChatViewProvider enforces application-scoped promptIdleTimeoutMs, clamps bounds, and clears pending permissions on prompt timeout', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-acp-wv-timeout-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const agentScript = createTimeoutTestAgentScript(base);

  let inspectIdleResult = { defaultValue: 300000, globalValue: undefined, workspaceValue: 15000 };
  let getIdleResult = 15000;

  const posted = [];
  let listener = null;
  const mockVscode = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (key === 'acp.promptIdleTimeoutMs') return inspectIdleResult;
            if (key === 'acp.agents') {
              return {
                defaultValue: {},
                globalValue: {
                  antigravity: {
                    label: 'Timeout Mock',
                    command: process.execPath,
                    args: [agentScript],
                    env: {},
                  },
                },
              };
            }
            return { defaultValue: undefined };
          },
          get(key) {
            if (key === 'acp.promptIdleTimeoutMs') return getIdleResult;
            return undefined;
          },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const {
    AcpChatViewProvider,
    getApplicationSetting,
    normalizePromptIdleTimeoutMs,
    getConfiguredPromptIdleTimeoutMs,
  } = loadAcpWebviewWithMock(mockVscode);

  // 1. Workspace override must be ignored in favor of defaultValue / globalValue / globalRemoteValue
  const cfg = mockVscode.workspace.getConfiguration();
  assert.equal(getApplicationSetting(cfg, 'acp.promptIdleTimeoutMs', 300000), 300000);
  assert.equal(getConfiguredPromptIdleTimeoutMs(cfg), 300000);

  inspectIdleResult = { defaultValue: 300000, globalRemoteValue: 45000, workspaceValue: 12000 };
  assert.equal(getConfiguredPromptIdleTimeoutMs(cfg), 45000);

  inspectIdleResult = { defaultValue: 300000, globalValue: 500, globalRemoteValue: 45000, workspaceValue: 12000 };
  assert.equal(getConfiguredPromptIdleTimeoutMs(cfg), 10000);

  inspectIdleResult = { defaultValue: 300000, globalValue: 9_999_999 };
  assert.equal(getConfiguredPromptIdleTimeoutMs(cfg), 1_800_000);

  for (const invalidVal of [NaN, Infinity, -100, 0, 'invalid', '', null, true, {}]) {
    assert.equal(normalizePromptIdleTimeoutMs(invalidVal, 300000), 300000);
  }
  assert.equal(normalizePromptIdleTimeoutMs(25000.6, 300000), 25001);

  // 2. Verify provider passes application-scoped setting (ignoring workspaceValue=15000) when no override given
  inspectIdleResult = { defaultValue: 300000, globalValue: 42000, workspaceValue: 15000 };
  const appProvider = new AcpChatViewProvider({ storageFilePath: path.join(base, 's1.json') });
  t.after(async () => { await appProvider.dispose(); });
  const appClient = await appProvider._ensureConnected(true);
  assert.equal(appClient.promptIdleTimeoutMs, 42000);
  assert.equal(appClient.promptMaxTimeoutMs, 1_800_000);
  await appProvider._disconnectClient();

  // 3. When prompt times out via hard cap while a WebView permission banner is pending, clearPermissions must be posted
  const timeoutProvider = new AcpChatViewProvider({
    storageFilePath: path.join(base, 's2.json'),
    promptIdleTimeoutMs: 100,
    promptMaxTimeoutMs: 220,
  });
  t.after(async () => { await timeoutProvider.dispose(); });
  timeoutProvider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://test',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { listener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  await listener({ type: 'sendPrompt', text: 'PERM_WAIT_THEN_HANG' });
  const permIdx = posted.findIndex((m) => m.type === 'permissionRequest');
  const clearIdx = posted.findIndex((m, idx) => idx > permIdx && m.type === 'clearPermissions');
  const errIdx = posted.findIndex((m) => m.type === 'turnError' && /max 220ms/.test(m.message));
  assert.ok(permIdx >= 0, 'Expected permissionRequest before timeout');
  assert.ok(clearIdx > permIdx, 'Expected clearPermissions after prompt timeout');
  assert.ok(errIdx > permIdx, 'Expected turnError on prompt timeout');
  assert.equal(timeoutProvider.pendingPermissions.size, 0);
  assert.equal(timeoutProvider.isPrompting, false);
});

test('AC-5 test harness deletes inherited KUCODE_ADMIN_PORT, KUCODE_ADMIN_TOKEN, and TRACEPARENT', () => {
  assert.equal(process.env.KUCODE_ADMIN_PORT, undefined);
  assert.equal(process.env.KUCODE_ADMIN_TOKEN, undefined);
  assert.equal(process.env.TRACEPARENT, undefined);
});

function createHubMockAgentScript(tempDir, name = 'mock-hub-agent.cjs') {
  const scriptPath = path.join(tempDir, name);
  const script = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReq = 1;
const pending = new Map();
let sessSeq = 1;
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function callClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = 'hub-c-' + (nextReq++);
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && !msg.method) {
    const h = pending.get(msg.id);
    if (h) { pending.delete(msg.id); if (msg.error) h.reject(new Error(msg.error.message || 'err')); else h.resolve(msg.result); }
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: process.env.MOCK_LABEL || 'HubMock', version: '1.0.0' },
        agentCapabilities: {
          loadSession: process.env.MOCK_LOAD === '1',
          sessionCapabilities: {
            resume: process.env.MOCK_RESUME === '1' ? {} : undefined,
            close: process.env.MOCK_CLOSE === '1' ? {} : undefined,
          },
        },
      },
    });
    return;
  }
  if (method === 'session/new') {
    send({ jsonrpc: '2.0', id, result: { sessionId: 'hub-sess-' + (sessSeq++) } });
    return;
  }
  if (method === 'session/resume' || method === 'session/load') {
    if (process.env.MOCK_AUTH_ON_RESUME === '1') {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Auth required' } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId } });
    return;
  }
  if (method === 'session/close') {
    if (process.env.MOCK_LOG_FILE) fs.appendFileSync(process.env.MOCK_LOG_FILE, 'close:' + params.sessionId + '\\n');
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const txt = (params.prompt || []).map((b) => b.text || '').join('\\n');
    const writeMatch = txt.match(/WRITE_FILE:([^:]+):([^\\s]+)/);
    if (writeMatch) {
      const target = path.isAbsolute(writeMatch[1]) ? writeMatch[1] : path.join(process.cwd(), writeMatch[1]);
      await callClient('fs/write_text_file', { sessionId: params.sessionId, path: target, content: writeMatch[2] + '\\n' });
    }
    const waitMatch = txt.match(/WAIT_FLAG:([^\\s]+)/);
    if (waitMatch) {
      const flag = waitMatch[1];
      while (!fs.existsSync(flag)) await new Promise((r) => setTimeout(r, 15));
    }
    const permMatch = txt.match(/REQ_PERM:([^:]+):([^\\s]+)/);
    if (permMatch) {
      const res = await callClient('session/request_permission', {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'tc-' + Date.now(), kind: permMatch[1], title: 'Op ' + permMatch[2], locations: [{ path: permMatch[2] }] },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      });
      if (process.env.MOCK_LOG_FILE) fs.appendFileSync(process.env.MOCK_LOG_FILE, 'perm:' + JSON.stringify(res) + '\\n');
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done:' + txt.slice(0, 40) } } },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    return;
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

test('AcpSessionManager enforces synchronous pool admission, LRU session/close eviction, and POOL_CAPACITY_EXCEEDED', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-hub-pool-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const closeLog = path.join(base, 'close.log');
  const scriptPath = createHubMockAgentScript(base);

  let capVal = 2;
  const mockVscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (key === 'acp.maxConcurrentSessions') return { defaultValue: 4, globalValue: capVal };
            if (key === 'acp.defaultAgent') return { defaultValue: 'alpha', globalValue: 'alpha' };
            if (key === 'acp.agents') {
              return {
                globalValue: {
                  alpha: { label: 'Alpha', command: process.execPath, args: [scriptPath], env: { MOCK_CLOSE: '1', MOCK_LOG_FILE: closeLog } },
                  beta: { label: 'Beta', command: process.execPath, args: [scriptPath], env: { MOCK_CLOSE: '1', MOCK_LOG_FILE: closeLog } },
                },
              };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'store.json') });
  t.after(async () => { await manager.dispose(); });

  const s1 = await manager.createSession({ agentId: 'alpha', focus: false });
  const s2 = await manager.createSession({ agentId: 'beta', focus: false });
  const s3 = await manager.createSession({ agentId: 'alpha', focus: false });

  await manager.connectSession(s1.localId);
  await manager.connectSession(s2.localId);
  const gate1 = path.join(base, 'g1.flag');
  const gate2 = path.join(base, 'g2.flag');
  const p1 = manager.sendPrompt(s1.localId, `WAIT_FLAG:${gate1}`);
  const p2 = manager.sendPrompt(s2.localId, `WAIT_FLAG:${gate2}`);
  await waitFor(() => manager.getSessionSnapshot(s1.localId).state === 'running' && manager.getSessionSnapshot(s2.localId).state === 'running');

  // Both s1 & s2 are running -> zero evictable -> s3 must fail synchronously without killing s1/s2
  await assert.rejects(() => manager.connectSession(s3.localId), (e) => e && e.code === 'POOL_CAPACITY_EXCEEDED');
  assert.equal(manager.getSessionSnapshot(s1.localId).state, 'running');
  assert.equal(manager.getSessionSnapshot(s2.localId).state, 'running');

  // Finish s1 in background -> becomes completed_unread (evictable); keep s2 running
  fs.writeFileSync(gate1, '1');
  await p1;
  assert.equal(manager.getSessionSnapshot(s1.localId).state, 'completed_unread');

  // Connect s3 -> evicts oldest completed_unread s1 (calling session/close), while preserving s1.unread === true
  await manager.connectSession(s3.localId);
  assert.equal(manager.getSessionSnapshot(s1.localId).connected, false);
  assert.equal(manager.getSessionSnapshot(s1.localId).state, 'completed_unread');
  assert.ok(fs.readFileSync(closeLog, 'utf8').includes('close:'));

  // Focusing s1 clears unread flag
  await manager.setSidebarFocus(s1.localId, true);
  assert.equal(manager.getSessionSnapshot(s1.localId).state, 'disconnected');

  fs.writeFileSync(gate2, '1');
  await p2;
});

test('AcpSessionManager enforces overlap conflict guard, keepTurnChanges, lexicographic undo locks, forkSession, and handoffSession redaction', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-hub-safety-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const sharedPath = path.join(workspace, 'shared.txt');
  fs.writeFileSync(sharedPath, 'BASE\n', 'utf8');

  const permLog = path.join(base, 'perm.log');
  const scriptPath = createHubMockAgentScript(base);
  const mockVscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (key === 'acp.agents') {
              return {
                globalValue: {
                  alpha: { label: 'Alpha', command: process.execPath, args: [scriptPath], env: { MOCK_LOG_FILE: permLog } },
                  beta: { label: 'Beta', command: process.execPath, args: [scriptPath], env: { MOCK_LOG_FILE: permLog } },
                },
              };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'store.json') });
  t.after(async () => { await manager.dispose(); });

  const s1 = await manager.createSession({ agentId: 'alpha', permissionMode: 'auto', focus: false });
  const s2 = await manager.createSession({ agentId: 'beta', permissionMode: 'auto', focus: false });
  await manager.connectSession(s1.localId);
  await manager.connectSession(s2.localId);

  const g1 = path.join(base, 'g1.flag');
  const turn1 = manager.sendPrompt(s1.localId, `WRITE_FILE:shared.txt:S1_EDIT WAIT_FLAG:${g1}`);
  await waitFor(() => fs.readFileSync(sharedPath, 'utf8') === 'S1_EDIT\n', { label: 's1 write' });

  // s2 in auto mode attempts edit on shared.txt -> must escalate to manual approval with overlapping_session_edit
  const permEvents = [];
  manager.on('permissionRequest', (e) => permEvents.push(e));
  const turn2 = manager.sendPrompt(s2.localId, 'REQ_PERM:edit:shared.txt');
  const req = await waitFor(() => permEvents.find((e) => e.localId === s2.localId), { label: 'overlap perm' });
  assert.equal(req.autoReason, 'overlapping_session_edit');
  assert.ok(manager.getSessionSnapshot(s1.localId).overlapFiles.includes('shared.txt'));
  assert.ok(manager.getSessionSnapshot(s2.localId).overlapFiles.includes('shared.txt'));

  manager.resolvePermission(req.permId, 'reject_once');
  await turn2;
  fs.writeFileSync(g1, '1');
  await turn1;

  // keepTurnChanges clears writtenPaths/overlap
  const s1Snap = manager.getSessionSnapshot(s1.localId);
  manager.keepTurnChanges(s1.localId, s1Snap.latestTurnId);
  assert.deepEqual(manager.getSessionSnapshot(s1.localId).overlapFiles, []);

  // forkSession and handoffSession redact secrets and do NOT auto-send
  const ghp = 'ghp_' + 'secretTokenValue1234567890abcdef';
  const sk = 'sk-' + 'proj-secretOpenAiKey1234567890abcdef';
  const s3 = await manager.createSession({ agentId: 'alpha', focus: false });
  await manager.connectSession(s3.localId);
  await manager.sendPrompt(s3.localId, `Investigate ${ghp} and ${sk}`);

  const forked = await manager.forkSession(s3.localId, { targetAgentId: 'beta' });
  assert.equal(forked.forkedFromLocalId, s3.localId);
  assert.equal(forked.agentId, 'beta');
  assert.equal(JSON.stringify(forked).includes(ghp), false);
  assert.equal(JSON.stringify(forked).includes(sk), false);

  const handed = await manager.handoffSession(s3.localId, 'beta');
  assert.equal(handed.handoffFromLocalId, s3.localId);
  assert.ok(handed.prefillPrompt.length > 0);
  assert.equal(handed.handoffContext.includes(ghp), false);
  assert.equal(handed.handoffContext.includes(sk), false);
});

test('AcpMissionControlPanel keeps background sessions alive on dispose and handles strict CSP/DOM safely', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-hub-mc-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const scriptPath = createHubMockAgentScript(base);
  const createdPanels = [];

  const mockVscode = {
    ViewColumn: { One: 1 },
    ConfigurationTarget: { Global: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (key === 'acp.agents') {
              return { globalValue: { alpha: { label: 'Alpha', command: process.execPath, args: [scriptPath], env: {} } } };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: {
      activeTextEditor: null,
      showInformationMessage() {},
      showErrorMessage() {},
      createWebviewPanel(viewType, title, col, options) {
        let onMsg = null;
        let onDispose = null;
        const p = {
          viewType,
          title,
          options,
          disposed: false,
          webview: {
            cspSource: 'vscode-webview://mc',
            html: '',
            options: {},
            posted: [],
            postMessage(m) { this.posted.push(m); },
            onDidReceiveMessage(fn) { onMsg = fn; return { dispose() {} }; },
          },
          reveal() {},
          onDidChangeViewState() { return { dispose() {} }; },
          onDidDispose(fn) { onDispose = fn; return { dispose() {} }; },
          dispose() { this.disposed = true; if (onDispose) onDispose(); },
          triggerMsg(m) { return onMsg ? onMsg(m) : undefined; },
        };
        createdPanels.push(p);
        return p;
      },
    },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager, AcpMissionControlPanel } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'store.json') });
  t.after(async () => { await manager.dispose(); });

  const s1 = await manager.createSession({ agentId: 'alpha', focus: true });
  await manager.connectSession(s1.localId);
  const flag = path.join(base, 'mc.flag');
  const turn = manager.sendPrompt(s1.localId, `WAIT_FLAG:${flag}`);
  await waitFor(() => manager.getSessionSnapshot(s1.localId).state === 'running');

  const mc = new AcpMissionControlPanel({ sessionManager: manager });
  const panel = mc.openOrReveal({ mode: 'split' });
  assert.equal(createdPanels.length, 1);
  assert.doesNotThrow(() => new Function(panel.webview.html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i)[1]));
  await panel.triggerMsg({ type: 'ready' });
  const stateMsg = panel.webview.posted.find((m) => m.type === 'missionControlState');
  assert.equal(stateMsg.paneCount, 2);

  // Closing Mission Control panel must NOT kill running background session
  panel.dispose();
  assert.equal(manager.getSessionSnapshot(s1.localId).state, 'running');
  fs.writeFileSync(flag, '1');
  await turn;
});

function createConcurrencyMockAgentScript(tempDir, name = 'mock-conc-agent.cjs') {
  const scriptPath = path.join(tempDir, name);
  const script = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReq = 1;
const pending = new Map();
let sessSeq = 1;
let cancelled = false;
if (process.env.MOCK_PID_FILE) {
  fs.appendFileSync(process.env.MOCK_PID_FILE, String(process.pid) + '\\n');
}
function logEvent(evt) {
  if (process.env.MOCK_LOG_FILE) {
    fs.appendFileSync(process.env.MOCK_LOG_FILE, evt + '\\n');
  }
}
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function callClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = 'conc-c-' + (nextReq++);
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && !msg.method) {
    const h = pending.get(msg.id);
    if (h) {
      pending.delete(msg.id);
      if (msg.error) h.reject(Object.assign(new Error(msg.error.message || 'err'), { code: msg.error.code }));
      else h.resolve(msg.result);
    }
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const delay = Number(process.env.MOCK_INIT_DELAY_MS || '0');
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    if (process.env.MOCK_FAIL_INIT === '1') {
      send({ jsonrpc: '2.0', id, error: { code: -32001, message: 'Init failed intentionally' } });
      return;
    }
    logEvent('initialize:' + process.pid);
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'ConcMock', version: '1.0.0' },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {} },
        },
      },
    });
    return;
  }
  if (method === 'session/new') {
    send({ jsonrpc: '2.0', id, result: { sessionId: 'conc-sess-' + (sessSeq++) } });
    return;
  }
  if (method === 'session/resume' || method === 'session/load') {
    logEvent(method + ':' + params.sessionId);
    send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId } });
    return;
  }
  if (method === 'session/close') {
    const delay = Number(process.env.MOCK_CLOSE_DELAY_MS || '0');
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    logEvent('close:' + params.sessionId);
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/cancel') {
    cancelled = true;
    return;
  }
  if (method === 'session/prompt') {
    cancelled = false;
    const txt = (params.prompt || []).map((b) => b.text || '').join('\\n');
    const waitMatch = txt.match(/WAIT_FLAG:([^\\s]+)/);
    if (waitMatch) {
      const flag = waitMatch[1];
      while (!cancelled && !fs.existsSync(flag)) await new Promise((r) => setTimeout(r, 15));
    }
    if (txt.includes('PROBE_UNTRUSTED_CLIENT_OPS')) {
      const results = {};
      for (const [key, methodName, reqParams] of [
        ['read', 'fs/read_text_file', { sessionId: params.sessionId, path: 'secret.txt' }],
        ['write', 'fs/write_text_file', { sessionId: params.sessionId, path: 'pwn.txt', content: 'PWNED' }],
        ['term', 'terminal/create', { sessionId: params.sessionId, command: process.execPath, args: ['-e', 'console.log(1)'] }],
      ]) {
        try {
          await callClient(methodName, reqParams);
          results[key] = 'ALLOWED';
        } catch (err) {
          results[key] = 'BLOCKED:' + err.message;
        }
      }
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(results) } },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply:' + txt } },
      },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } });
    return;
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

test('P0 [Fix 1] AcpSessionManager deduplicates connectSession + sendPrompt when state=running, coalesces reopenSession, and preserves interrupted turns', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-fix1-cas-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const pidFile = path.join(base, 'pids.log');
  const logFile = path.join(base, 'events.log');
  const scriptPath = createConcurrencyMockAgentScript(base);

  const mockVscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (key === 'acp.agents') {
              return {
                globalValue: {
                  alpha: {
                    label: 'Alpha',
                    command: process.execPath,
                    args: [scriptPath],
                    env: { MOCK_INIT_DELAY_MS: '80', MOCK_PID_FILE: pidFile, MOCK_LOG_FILE: logFile },
                  },
                },
              };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'store.json') });
  t.after(async () => { await manager.dispose(); });

  // 1. Concurrent connectSession + sendPrompt (sets state='running') + connectSession must spawn only ONE subprocess
  const s1 = await manager.createSession({ agentId: 'alpha', focus: true });
  const c1 = manager.connectSession(s1.localId);
  const p1 = manager.sendPrompt(s1.localId, 'Hello single process');
  const c2 = manager.connectSession(s1.localId);
  const [client1, _promptDone, client2] = await Promise.all([c1, p1, c2]);
  assert.ok(client1 && client2);
  assert.equal(client1, client2, 'Concurrent connectSession/sendPrompt must reuse same client');
  const pidsAfterFirst = fs.readFileSync(pidFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(pidsAfterFirst.length, 1, 'Must spawn exactly 1 ACP child process');

  // 2. Concurrent reopenSession while connectSession with same remoteSessionId is in flight must coalesce without killing generation
  const remoteId = manager.getSessionSnapshot(s1.localId).remoteSessionId;
  await manager.disconnectSession(s1.localId, { preserveTitle: true });
  const rawSess = manager._sessions.get(s1.localId);
  rawSess.remoteSessionId = remoteId;

  const connInFlight = manager.connectSession(s1.localId, { resumeSessionId: remoteId, fallbackToNew: true });
  const reopenInFlight = manager.reopenSession(s1.localId, { focus: true });
  const [resumedClient, reopenResult] = await Promise.all([connInFlight, reopenInFlight]);
  assert.ok(resumedClient && resumedClient.connected);
  assert.equal(reopenResult.connected, true);
  assert.equal(reopenResult.mode, 'native');
  const pidsAfterReopen = fs.readFileSync(pidFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(pidsAfterReopen.length, 2, 'reopenSession must coalesce onto in-flight connectSession without spawning duplicate');

  // 3. Disconnecting mid-turn preserves turn status='interrupted' and does NOT let stale catch clobber newer activeMutatingPaths
  const flag = path.join(base, 'turn.flag');
  const slowTurn = manager.sendPrompt(s1.localId, `WAIT_FLAG:${flag}`);
  await waitFor(() => manager.getSessionSnapshot(s1.localId).state === 'running');
  rawSess.activeMutatingPaths.add('/tmp/old-path.js');
  await manager.disconnectSession(s1.localId, { preserveTitle: true });
  // Simulate newer generation immediately adding a path
  rawSess.activeMutatingPaths.add('/tmp/newer-gen-path.js');
  await slowTurn;
  const turns = manager.getSessionSnapshot(s1.localId).turns;
  const lastTurn = turns[turns.length - 1];
  assert.equal(lastTurn.status, 'interrupted', 'Stale sendPrompt catch must preserve interrupted status');
  assert.ok(rawSess.activeMutatingPaths.has('/tmp/newer-gen-path.js'), 'Stale turn must not clear newer generation activeMutatingPaths');
});

test('P1 [Fix 2] _evictSession deduplicates concurrent evictions and prevents stale eviction from clobbering newer connectSession', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-fix2-evict-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const logFile = path.join(base, 'evict.log');
  const scriptPath = createConcurrencyMockAgentScript(base);

  const mockVscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (key === 'acp.agents') {
              return {
                globalValue: {
                  alpha: {
                    label: 'Alpha',
                    command: process.execPath,
                    args: [scriptPath],
                    env: { MOCK_CLOSE_DELAY_MS: '100', MOCK_LOG_FILE: logFile },
                  },
                },
              };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'store.json') });
  t.after(async () => { await manager.dispose(); });

  const s1 = await manager.createSession({ agentId: 'alpha', focus: false });
  await manager.connectSession(s1.localId);
  const sess = manager._sessions.get(s1.localId);
  sess.modes = { currentModeId: 'code', availableModes: [{ id: 'code', name: 'Code' }] };

  // Start two concurrent evictions + immediate reconnect on the same session
  const evict1 = manager._evictSession(sess);
  assert.equal(sess.client, null, '_evictSession must clear client synchronously');
  assert.equal(sess.slotReserved, false, '_evictSession must clear slotReserved synchronously');
  assert.ok(sess._evictPromise, '_evictSession must expose _evictPromise synchronously');
  const evict2 = manager._evictSession(sess);
  const reconnectP = manager.connectSession(s1.localId);

  const [, , newClient] = await Promise.all([evict1, evict2, reconnectP]);
  assert.ok(newClient && newClient.connected, 'connectSession after eviction must remain connected');
  assert.equal(manager.getSessionSnapshot(s1.localId).connected, true);
  assert.equal(manager.getSessionSnapshot(s1.localId).state, 'idle', 'Stale eviction completion must not overwrite newer connected state to disconnected');

  const events = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean);
  const closeLines = events.filter((l) => l.startsWith('close:'));
  assert.equal(closeLines.length, 1, 'Concurrent _evictSession calls must deduplicate and invoke session/close only once');
  const closeIdx = events.findIndex((l) => l.startsWith('close:'));
  const secondInitIdx = events.map((l, idx) => (l.startsWith('initialize:') ? idx : -1)).filter((i) => i >= 0)[1];
  assert.ok(closeIdx < secondInitIdx, 'connectSession must await _evictPromise completion before spawning replacement client');
});

test('P1 [Fix 3] _reservePoolSlotForSession evicts neededEvictions when cap lowered and launchParallelTasks reserves slots atomically', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-fix3-pool-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const scriptPath = createConcurrencyMockAgentScript(base);

  let capVal = 4;
  const mockVscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (key === 'acp.maxConcurrentSessions') return { defaultValue: 4, globalValue: capVal };
            if (key === 'acp.agents') {
              return {
                globalValue: {
                  alpha: { label: 'Alpha', command: process.execPath, args: [scriptPath], env: {} },
                },
              };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'store.json') });
  t.after(async () => { await manager.dispose(); });

  // Connect 4 idle sessions while cap=4
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const s = await manager.createSession({ agentId: 'alpha', focus: false });
    await manager.connectSession(s.localId);
    manager._sessions.get(s.localId).lastInteractionAt = 1000 + i * 100;
    ids.push(s.localId);
  }
  assert.equal(manager.getFleetStatusSummary().liveCount, 4);

  // Lower cap to 2 -> connecting a 5th session must evict 3 oldest victims (4 + 1 - 2 = 3)
  capVal = 2;
  const s5 = await manager.createSession({ agentId: 'alpha', focus: false });
  await manager.connectSession(s5.localId);
  assert.equal(manager.getFleetStatusSummary().liveCount, 2, 'Must evict enough victims to respect lowered maxConcurrentSessions=2');
  assert.equal(manager.getSessionSnapshot(ids[0]).connected, false);
  assert.equal(manager.getSessionSnapshot(ids[1]).connected, false);
  assert.equal(manager.getSessionSnapshot(ids[2]).connected, false);
  assert.equal(manager.getSessionSnapshot(ids[3]).connected, true);
  assert.equal(manager.getSessionSnapshot(s5.localId).connected, true);

  // Concurrent launchParallelTasks calls when cap=2 and 0 occupied: first call synchronously reserves 2 slots, second rejects immediately with 0 leaks
  await manager.disconnectSession(ids[3]);
  await manager.disconnectSession(s5.localId);
  const countBeforeRace = manager.listFleetSummaries().length;
  const pLaunch1 = manager.launchParallelTasks([
    { agentId: 'alpha', prompt: 'Task 1' },
    { agentId: 'alpha', prompt: 'Task 2' },
  ]);
  await assert.rejects(
    () => manager.launchParallelTasks([{ agentId: 'alpha', prompt: 'Task 3' }]),
    (e) => e && e.code === 'POOL_CAPACITY_EXCEEDED'
  );
  const launched = await pLaunch1;
  assert.equal(launched.length, 2);
  assert.equal(manager.listFleetSummaries().length, countBeforeRace + 2, 'Rejected concurrent launchParallelTasks must create zero partial sessions');

  // If launchParallelTasks fails (unknown agent), slotReserved must be released cleanly
  await Promise.all(launched.map((s) => manager.disconnectSession(s.localId)));
  await assert.rejects(
    () => manager.launchParallelTasks([{ agentId: 'nonexistent-agent', prompt: 'Fail' }]),
    /エージェント設定が見つかりません/
  );
  assert.equal(manager._countOccupiedSlots(), 0, 'Failed launchParallelTasks must release pre-reserved slots');
});

test('P1 [Fix 4] undoTurnChanges rejects symlink swap inside withPathWriteLock before reading/writing/unlinking', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-fix4-sym-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'ws');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(workspace, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  const targetFile = path.join(workspace, 'doc.txt');
  const outsideFile = path.join(outside, 'secret.txt');
  fs.writeFileSync(targetFile, 'BEFORE\n', 'utf8');
  fs.writeFileSync(outsideFile, 'OUTSIDE_UNTOUCHED\n', 'utf8');

  const mockVscode = {
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() { return { get() { return undefined; } }; },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 's.json') });
  t.after(async () => { await manager.dispose(); });

  const s = await manager.createSession({ focus: true });
  const sess = manager._sessions.get(s.localId);
  sess.activeTurnId = 'turn-sym';
  await manager._recordPreTurnSnapshot(s.localId, targetFile);
  fs.writeFileSync(targetFile, 'AFTER\n', 'utf8');
  manager._capturePostTurnSnapshots(sess, 'turn-sym');
  sess.activeTurnId = null;

  // Hold path write lock while initiating undoTurnChanges, then swap targetFile to an outside symlink BEFORE releasing lock
  const safeTarget = fs.realpathSync(targetFile);
  let releaseHold;
  const holdReady = new Promise((r) => {
    manager.withPathWriteLock(safeTarget, async () => {
      r();
      await new Promise((res) => { releaseHold = res; });
    });
  });
  await holdReady;

  const undoPromise = manager.undoTurnChanges(s.localId, 'turn-sym');
  // Now targetFile is still a regular file before undo acquires the lock; swap it while undo is queued inside withPathWriteLock!
  fs.unlinkSync(targetFile);
  fs.symlinkSync(outsideFile, targetFile);
  releaseHold();

  await assert.rejects(() => undoPromise, /シンボリックリンク|Symlink|escapes/i);
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'OUTSIDE_UNTOUCHED\n', 'Outside symlink target must remain completely untouched');
});

test('P1 [Fix 5] Untrusted workspace revokes resolvePermission, forkSession, handoffSession, permissionDecision, setPermissionMode, and AcpSessionClient fs/terminal ops', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-fix5-trust-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'secret.txt'), 'TOP_SECRET\n', 'utf8');
  const scriptPath = createConcurrencyMockAgentScript(base);

  let trusted = true;
  const posted = [];
  let messageListener = null;

  const mockVscode = {
    ConfigurationTarget: { Global: 1 },
    workspace: {
      get isTrusted() { return trusted; },
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (key === 'acp.defaultAgent') {
              return { defaultValue: 'alpha', globalValue: 'alpha' };
            }
            if (key === 'acp.agents') {
              return { globalValue: { alpha: { label: 'Alpha', command: process.execPath, args: [scriptPath], env: {} } } };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager, AcpChatViewProvider } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 's.json') });
  const provider = new AcpChatViewProvider({ sessionManager: manager });
  t.after(async () => {
    await provider.dispose();
    await manager.dispose();
  });

  provider.resolveWebviewView({
    visible: true,
    webview: {
      cspSource: 'vscode-webview://trust',
      html: '',
      options: {},
      postMessage(m) { posted.push(m); },
      onDidReceiveMessage(fn) { messageListener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  await messageListener({ type: 'ready' });
  const sessId = provider.focusedSessionId;
  await manager.connectSession(sessId);

  // Create pending permission while trusted
  const permPromise = manager._handlePermissionFromAgent(sessId, {
    toolCall: { kind: 'execute', title: 'Run tool', rawInput: { command: 'id' } },
    options: [
      { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
    ],
  });
  const permReq = await waitFor(() => posted.find((m) => m.type === 'permissionRequest'));

  // Revoke workspace trust mid-session!
  trusted = false;

  // 1. AcpSessionManager.resolvePermission cancels and throws
  assert.throws(() => manager.resolvePermission(permReq.permId, 'allow_once'), /Trust this workspace/);
  assert.deepEqual(await permPromise, { outcome: { outcome: 'cancelled' } });

  // 2. forkSession & handoffSession reject
  await assert.rejects(() => manager.forkSession(sessId), /Trust this workspace/);
  await assert.rejects(() => manager.handoffSession(sessId, 'alpha'), /Trust this workspace/);

  // 3. _handleWebviewMessage blocks permissionDecision and setPermissionMode
  const errCursor = posted.length;
  await messageListener({ type: 'permissionDecision', permId: 'p-1', optionId: 'allow_once' });
  await messageListener({ type: 'setPermissionMode', mode: 'allowAll' });
  const trustErrors = posted.slice(errCursor).filter((m) => m.type === 'error' && /Trust this workspace/.test(m.message));
  assert.equal(trustErrors.length, 2);
  assert.equal(provider.permissionMode, 'ask');

  // 4. Connected AcpSessionClient rejects fs/read_text_file, fs/write_text_file, terminal/create via wired isWorkspaceTrusted callback
  const liveClient = manager._sessions.get(sessId).client;
  assert.ok(liveClient && liveClient.connected);
  await assert.rejects(() => liveClient._handleReadTextFile({ path: 'secret.txt' }), /untrusted/i);
  await assert.rejects(() => liveClient._handleWriteTextFile({ path: 'pwn.txt', content: 'BAD' }), /untrusted/i);
  await assert.rejects(() => liveClient._handleTerminalCreate({ command: process.execPath, args: ['-e', '1'] }), /untrusted/i);
  assert.equal(fs.existsSync(path.join(workspace, 'pwn.txt')), false);
});

test('P1 [Fix 6] Sidebar #triageBar, switchToAutoSession, and MC #mcTriageBar omit Allow Once / Auto when only allow_always exists', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-fix6-once-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const mockVscode = {
    ViewColumn: { One: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: base } }],
      textDocuments: [],
      getConfiguration() { return { get() { return undefined; } }; },
    },
    window: {
      activeTextEditor: null,
      showInformationMessage() {},
      showErrorMessage() {},
      createWebviewPanel(_vt, _t, _c, _o) {
        return {
          webview: { cspSource: 'vscode-webview://mc', html: '', options: {}, postMessage() {}, onDidReceiveMessage() { return { dispose() {} }; } },
          onDidChangeViewState() { return { dispose() {} }; },
          onDidDispose() { return { dispose() {} }; },
          reveal() {},
          dispose() {},
        };
      },
    },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager, AcpChatViewProvider, AcpMissionControlPanel } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 's.json') });
  const provider = new AcpChatViewProvider({ sessionManager: manager });
  const mc = new AcpMissionControlPanel({ sessionManager: manager });
  t.after(async () => {
    mc.dispose();
    await provider.dispose();
    await manager.dispose();
  });

  function runHtmlInDom(html) {
    const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/i);
    assert.ok(scriptMatch);
    const elementsById = new Map();
    const makeNode = (tagName, id = '') => {
      const classes = new Set();
      const listeners = new Map();
      let textVal = '';
      const node = {
        tagName: String(tagName || 'DIV').toUpperCase(),
        id,
        value: 'ask',
        title: '',
        disabled: false,
        checked: false,
        open: false,
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        parentNode: null,
        childNodes: [],
        children: [],
        options: [],
        dataset: {},
        classList: {
          add(...cs) { cs.forEach((c) => classes.add(c)); },
          remove(...cs) { cs.forEach((c) => classes.delete(c)); },
          contains(c) { return classes.has(c); },
          toggle(c, f) { const n = f === undefined ? !classes.has(c) : Boolean(f); if (n) classes.add(c); else classes.delete(c); return n; },
        },
        get className() { return Array.from(classes).join(' '); },
        set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
        get textContent() { return this.childNodes.length === 0 ? textVal : this.childNodes.map((c) => c.textContent || '').join(''); },
        set textContent(v) { textVal = String(v ?? ''); this.childNodes = []; this.children = []; },
        setAttribute() {},
        getAttribute() { return null; },
        appendChild(child) {
          if (!child) return child;
          child.parentNode = this;
          this.childNodes.push(child);
          if (child.tagName !== '#TEXT') {
            this.children.push(child);
            if (this.tagName === 'SELECT' && child.tagName === 'OPTION') this.options.push(child);
          }
          return child;
        },
        addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
        click() { for (const fn of listeners.get('click') || []) fn({ preventDefault() {} }); },
        focus() {},
      };
      if (id) elementsById.set(id, node);
      return node;
    };
    for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*id=["']([^"']+)["'][^>]*>/gi)) {
      makeNode(m[1], m[2]);
    }
    const posted = [];
    const windowListeners = new Map();
    const sandbox = {
      Date, Math, JSON, Array, String, Number, Boolean, RegExp, Map, Set, console,
      acquireVsCodeApi: () => ({ postMessage(m) { posted.push(m); } }),
      document: {
        activeElement: null,
        getElementById(id) { return elementsById.get(id) || makeNode('div', id); },
        createElement(tag) { return makeNode(tag); },
        createTextNode(txt) { const tn = makeNode('#TEXT'); tn.textContent = String(txt ?? ''); return tn; },
      },
      window: {
        addEventListener(type, fn) { if (!windowListeners.has(type)) windowListeners.set(type, []); windowListeners.get(type).push(fn); },
      },
    };
    vm.runInNewContext(scriptMatch[1], sandbox);
    return {
      elementsById,
      posted,
      deliver(data) { for (const fn of windowListeners.get('message') || []) fn({ data }); },
      collectButtons(root) {
        const btns = [];
        (function walk(n) {
          if (n.tagName === 'BUTTON') btns.push(n);
          for (const c of n.children || []) walk(c);
        })(root);
        return btns;
      },
    };
  }

  // 1. Sidebar Webview: only allow_always offered -> #triageBar must omit Allow Once and permActions must omit Auto button
  const sbDom = runHtmlInDom(provider.buildWebviewHtml({ cspSource: 'vscode-webview://sb' }));
  sbDom.deliver({
    type: 'bootstrap',
    agents: [{ id: 'alpha', label: 'Alpha', installed: true }],
    activeAgentId: 'alpha',
    permissionMode: 'ask',
    connected: true,
    focusedSessionId: 'loc-1',
    fleet: {
      focusedSessionId: 'loc-1',
      sessions: [{ localId: 'loc-1', agentId: 'alpha', state: 'idle' }, { localId: 'loc-2', agentId: 'beta', state: 'awaiting_approval' }],
      waitingItems: [{
        localId: 'loc-2',
        agentId: 'beta',
        sessionTitle: 'Bg task',
        permId: 'perm-always-only',
        title: 'Run shell',
        options: [
          { optionId: 'allow_always_1', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'reject_1', name: 'Reject', kind: 'reject_once' },
        ],
      }],
    },
  });
  const sbTriageBtns = sbDom.collectButtons(sbDom.elementsById.get('triageBar')).map((b) => b.textContent);
  assert.equal(sbTriageBtns.includes('Allow Once'), false, 'Sidebar #triageBar must omit Allow Once when only allow_always exists');
  assert.ok(sbTriageBtns.includes('Jump') && sbTriageBtns.includes('Reject'));

  sbDom.deliver({
    type: 'permissionRequest',
    permId: 'perm-focused-always',
    title: 'Run shell',
    options: [
      { optionId: 'allow_always_1', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject_1', name: 'Reject', kind: 'reject_once' },
    ],
  });
  const permBtnTexts = sbDom.collectButtons(sbDom.elementsById.get('permActions')).map((b) => b.textContent);
  assert.equal(permBtnTexts.includes('このセッションは Auto'), false, 'Auto button must be omitted when only allow_always exists');

  // When allow_once IS present, Allow Once & Auto buttons render and send allow_once_1
  sbDom.deliver({
    type: 'triageUpdate',
    items: [{
      localId: 'loc-2',
      agentId: 'beta',
      permId: 'perm-has-once',
      title: 'Edit file',
      options: [
        { optionId: 'allow_always_1', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'allow_once_1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_1', name: 'Reject', kind: 'reject_once' },
      ],
    }],
  });
  const allowOnceBtn = sbDom.collectButtons(sbDom.elementsById.get('triageBar')).find((b) => b.textContent === 'Allow Once');
  assert.ok(allowOnceBtn);
  allowOnceBtn.click();
  assert.ok(sbDom.posted.some((m) => m.type === 'triagePermission' && m.permId === 'perm-has-once' && m.optionId === 'allow_once_1'));

  // 2. Mission Control #mcTriageBar: only allow_always offered -> must omit Allow Once
  const mcDom = runHtmlInDom(mc.buildMissionControlHtml({ cspSource: 'vscode-webview://mc' }));
  mcDom.deliver({
    type: 'missionControlState',
    paneCount: 1,
    paneSessionIds: [],
    fleet: {
      sessions: [],
      waitingItems: [{
        localId: 'loc-2',
        agentId: 'beta',
        permId: 'perm-mc-always',
        title: 'Run shell',
        options: [
          { optionId: 'allow_always_1', name: 'Allow always', kind: 'allow_always' },
          { optionId: 'reject_1', name: 'Reject', kind: 'reject_once' },
        ],
      }],
    },
  });
  const mcTriageBtns = mcDom.collectButtons(mcDom.elementsById.get('mcTriageBar')).map((b) => b.textContent);
  assert.equal(mcTriageBtns.includes('Allow Once'), false, 'MC #mcTriageBar must omit Allow Once when only allow_always exists');
  assert.ok(mcTriageBtns.includes('Open Pane') && mcTriageBtns.includes('Reject'));
});

test('P1 [Fix 7] Redacts secrets across overlapFiles, changedFiles, sessionTitle, permissionRequest, and webview error catch handlers', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-fix7-redact-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  const ghpSecret = 'ghp_' + 'AbCdEfGhIjKlMnOpQrStUvWxYz123456';
  const skSecret = 'sk-' + 'proj-1234567890abcdefghijklmnop';

  const sbPosted = [];
  const mcPosted = [];
  let sbListener = null;
  let mcListener = null;

  const mockVscode = {
    ViewColumn: { One: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() { return { get() { return undefined; } }; },
    },
    window: {
      activeTextEditor: null,
      showInformationMessage() {},
      showErrorMessage() {},
      createWebviewPanel() {
        return {
          disposed: false,
          webview: {
            cspSource: 'vscode-webview://mc',
            html: '',
            options: {},
            postMessage(m) { mcPosted.push(m); },
            onDidReceiveMessage(fn) { mcListener = fn; return { dispose() {} }; },
          },
          onDidChangeViewState() { return { dispose() {} }; },
          onDidDispose() { return { dispose() {} }; },
          reveal() {},
          dispose() { this.disposed = true; },
        };
      },
    },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager, AcpChatViewProvider, AcpMissionControlPanel } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 's.json') });
  const provider = new AcpChatViewProvider({ sessionManager: manager });
  const mc = new AcpMissionControlPanel({ sessionManager: manager });
  t.after(async () => {
    mc.dispose();
    await provider.dispose();
    await manager.dispose();
  });

  provider.resolveWebviewView({
    visible: true,
    webview: {
      cspSource: 'vscode-webview://sb',
      html: '',
      options: {},
      postMessage(m) { sbPosted.push(m); },
      onDidReceiveMessage(fn) { sbListener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });
  mc.openOrReveal({ mode: 'single' });

  // 1. sessionTitle setter & permissionRequest sessionTitle redaction
  provider.sessionTitle = `Debug ${ghpSecret}`;
  assert.equal(provider.sessionTitle.includes(ghpSecret), false);
  const focusedSess = manager._sessions.get(provider.focusedSessionId);
  focusedSess.title = `Raw ${skSecret}`;
  const permP = manager._handlePermissionFromAgent(focusedSess.localId, {
    toolCall: { kind: 'execute', title: 'Tool', rawInput: { command: 'id' } },
    options: [{ optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }],
  });
  const permReq = await waitFor(() => sbPosted.find((m) => m.type === 'permissionRequest'));
  assert.equal(permReq.sessionTitle.includes(skSecret), false, 'permissionRequest.sessionTitle must be redacted');
  manager.resolvePermission(permReq.permId, 'reject_once');
  await permP;

  // 2. overlapFiles and _sanitizeChangedFile redaction
  const s2 = await manager.createSession({ focus: false });
  const sess2 = manager._sessions.get(s2.localId);
  const secretPath = path.join(workspace, `token-${ghpSecret}.txt`);
  focusedSess.state = 'running';
  sess2.state = 'running';
  focusedSess.writtenPaths.add(secretPath);
  sess2.writtenPaths.add(secretPath);
  manager._recomputeOverlaps();
  assert.ok(focusedSess.overlapFiles.length === 1);
  assert.equal(focusedSess.overlapFiles[0].includes(ghpSecret), false, 'overlapFiles must redact secret patterns');
  const sanitizedFile = manager.sessionStore._sanitizeChangedFile({ path: `dir/${skSecret}.txt`, relPath: `dir/${skSecret}.txt` });
  assert.equal(sanitizedFile.path.includes(skSecret), false);
  assert.equal(sanitizedFile.relPath.includes(skSecret), false);

  // 3. Webview onDidReceiveMessage .catch error redaction (Sidebar + Mission Control)
  await sbListener({ type: 'reopenSession', localId: `missing-${ghpSecret}` });
  const sbErr = [...sbPosted].reverse().find((m) => m.type === 'error');
  assert.ok(sbErr && !sbErr.message.includes(ghpSecret), 'Sidebar webview catch error must redact secret');

  // Force MC _handleMessage error with secret
  await mcListener({ type: 'launchParallelTasks', tasks: [{ agentId: `bad-${skSecret}`, prompt: 'hi' }] });
  const mcErr = [...mcPosted].reverse().find((m) => m.type === 'error');
  assert.ok(mcErr && !mcErr.message.includes(skSecret), 'Mission Control webview catch error must redact secret');

  // 4. _getTurnChangedFilesSummary and listFleetSummaries redact secret filenames and omit absPath
  const secretTurnFile = path.join(workspace, `secret-${skSecret}.txt`);
  fs.writeFileSync(secretTurnFile, 'before', 'utf8');
  focusedSess.activeTurnId = 'turn-redaction-1';
  await manager._recordPreTurnSnapshot(focusedSess.localId, secretTurnFile);
  fs.writeFileSync(secretTurnFile, 'after', 'utf8');
  manager._capturePostTurnSnapshots(focusedSess, 'turn-redaction-1');
  const turnSummaryFiles = manager._getTurnChangedFilesSummary(focusedSess, 'turn-redaction-1');
  assert.equal(turnSummaryFiles.length, 1);
  assert.equal(turnSummaryFiles[0].path.includes(skSecret), false, 'turnChanges path must redact secret');
  assert.equal(turnSummaryFiles[0].relPath.includes(skSecret), false, 'turnChanges relPath must redact secret');
  assert.equal('absPath' in turnSummaryFiles[0], false, 'turnChanges must omit absPath');

  focusedSess.turns.push({
    id: 'turn-redaction-2',
    prompt: 'check',
    changedFiles: [
      { path: `secret-${skSecret}.txt`, relPath: `secret-${skSecret}.txt`, absPath: secretTurnFile, created: false, existed: true, undone: false },
    ],
  });
  const fleet = manager.listFleetSummaries();
  const focusedFleet = fleet.find((item) => item.localId === focusedSess.localId);
  assert.ok(focusedFleet, 'focused session must appear in fleet summary');
  assert.equal(focusedFleet.latestTurnId, 'turn-redaction-2');
  assert.equal(focusedFleet.latestChangedFiles.length, 1);
  assert.equal(focusedFleet.latestChangedFiles[0].path.includes(skSecret), false, 'latestChangedFiles.path must redact secret');
  assert.equal(focusedFleet.latestChangedFiles[0].relPath.includes(skSecret), false, 'latestChangedFiles.relPath must redact secret');
  assert.equal('absPath' in focusedFleet.latestChangedFiles[0], false, 'latestChangedFiles must omit absPath');
  assert.equal(focusedFleet.turns[focusedFleet.turns.length - 1].changedFiles[0].path.includes(skSecret), false);
  assert.equal('absPath' in focusedFleet.turns[focusedFleet.turns.length - 1].changedFiles[0], false);
});

test('Codex P1 [lock-dag] tracks per-turn actual writes under path lock and rejects undo after concurrent or ABA session writes while allowing sequential undo', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-codex-p1-undo-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  const sharedPath = path.join(workspace, 'shared.txt');
  const abaPath = path.join(workspace, 'aba.txt');
  fs.writeFileSync(sharedPath, 'ORIG_SHARED\n', 'utf8');
  fs.writeFileSync(abaPath, 'ORIG_ABA\n', 'utf8');

  const agentScript = createHubMockAgentScript(base, 'undo-race-agent.cjs');
  const mockVscode = {
    ViewColumn: { One: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            const k = String(key || '').replace(/^kucode\./, '');
            if (k === 'acp.defaultAgent') return { defaultValue: 'alpha', globalValue: 'alpha' };
            if (k === 'acp.permissionMode') return { defaultValue: 'allowAll', globalValue: 'allowAll' };
            if (k === 'acp.maxConcurrentSessions') return { defaultValue: 4, globalValue: 4 };
            if (k === 'acp.agents') {
              return {
                defaultValue: {},
                globalValue: {
                  alpha: { label: 'Alpha', command: process.execPath, args: [agentScript], env: { MOCK_RESUME: '1' } },
                  beta: { label: 'Beta', command: process.execPath, args: [agentScript], env: { MOCK_RESUME: '1' } },
                },
              };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'sessions.json') });
  t.after(async () => { await manager.dispose(); });

  const sA = await manager.createSession({ agentId: 'alpha', permissionMode: 'allowAll', focus: true });
  const sB = await manager.createSession({ agentId: 'beta', permissionMode: 'allowAll', focus: false });
  const idA = sA.localId;
  const idB = sB.localId;
  await manager.connectSession(idA);
  await manager.connectSession(idB);

  // Scenario A: A writes BY_A and holds turn open; B overwrites BY_B and completes; A completes -> undoTurnChanges(A) MUST reject and keep BY_B
  const flagA1 = path.join(base, 'hold-a1.flag');
  const turnAPromise = manager.sendPrompt(idA, `WRITE_FILE:${sharedPath}:BY_A WAIT_FLAG:${flagA1}`);
  await waitFor(() => fs.readFileSync(sharedPath, 'utf8') === 'BY_A\n', { label: 'A wrote BY_A' });

  await manager.sendPrompt(idB, `WRITE_FILE:${sharedPath}:BY_B`);
  assert.equal(fs.readFileSync(sharedPath, 'utf8'), 'BY_B\n');

  fs.writeFileSync(flagA1, 'go', 'utf8');
  await turnAPromise;
  const turnsA1 = manager.getSessionSnapshot(idA).turns;
  const turnIdA1 = turnsA1[turnsA1.length - 1].id;

  await assert.rejects(
    () => manager.undoTurnChanges(idA, turnIdA1),
    (err) => err instanceof Error && err.message.length > 0,
    'undoTurnChanges(A) must reject when B overwrote the file before A finished'
  );
  assert.equal(fs.readFileSync(sharedPath, 'utf8'), 'BY_B\n', 'B changes must remain intact after rejected A undo');

  // Scenario B: ABA identical-bytes overwrite -> A cannot undo while B holds newer revision; once B undoes, A can undo cleanly
  const flagA2 = path.join(base, 'hold-a2.flag');
  const turnA2Promise = manager.sendPrompt(idA, `WRITE_FILE:${abaPath}:SAME WAIT_FLAG:${flagA2}`);
  await waitFor(() => fs.readFileSync(abaPath, 'utf8') === 'SAME\n', { label: 'A wrote SAME' });

  await manager.sendPrompt(idB, `WRITE_FILE:${abaPath}:SAME`);
  const turnsB2 = manager.getSessionSnapshot(idB).turns;
  const turnIdB2 = turnsB2[turnsB2.length - 1].id;

  fs.writeFileSync(flagA2, 'go', 'utf8');
  await turnA2Promise;
  const turnsA2 = manager.getSessionSnapshot(idA).turns;
  const turnIdA2 = turnsA2[turnsA2.length - 1].id;

  await assert.rejects(
    () => manager.undoTurnChanges(idA, turnIdA2),
    (err) => err instanceof Error && err.message.length > 0,
    'undoTurnChanges(A) must reject even on identical-bytes ABA overwrite while B holds newer write revision'
  );

  // Sequential LIFO undo: undo B first -> succeeds (restores SAME), then undo A -> succeeds (restores ORIG_ABA)
  await manager.undoTurnChanges(idB, turnIdB2);
  assert.equal(fs.readFileSync(abaPath, 'utf8'), 'SAME\n');
  await manager.undoTurnChanges(idA, turnIdA2);
  assert.equal(fs.readFileSync(abaPath, 'utf8'), 'ORIG_ABA\n');

  // Scenario C: In-flight async writeOpenEditorText interrupted/finalized before resolving preserves turnId in _pathWriteHistory & Undo snapshot
  const inFlightPath = path.join(workspace, 'inflight.txt');
  fs.writeFileSync(inFlightPath, 'ORIG_INFLIGHT\n', 'utf8');
  const rawB = manager._sessions.get(idB);
  const origWriteOpenEditor = rawB.client.writeOpenEditorText;
  let editorWriteStartedResolve;
  const editorWriteStarted = new Promise((r) => { editorWriteStartedResolve = r; });
  let releaseEditorWrite;
  const editorWriteGate = new Promise((r) => { releaseEditorWrite = r; });
  rawB.client.writeOpenEditorText = async (absPath, content) => {
    editorWriteStartedResolve();
    await editorWriteGate;
    fs.writeFileSync(absPath, content, 'utf8');
    return true;
  };
  const inFlightTurnP = manager.sendPrompt(idB, `WRITE_FILE:${inFlightPath}:COMMITTED_AFTER_INTERRUPT`);
  await editorWriteStarted;

  const interruptedTurnId = rawB.activeTurnId;
  assert.ok(interruptedTurnId, 'activeTurnId must exist while writeOpenEditorText is in flight');
  manager._finalizeActiveTurnAsInterrupted(rawB);
  rawB.activeTurnId = null;
  manager._capturePostTurnSnapshots(rawB, interruptedTurnId);
  const canonicalInFlight = fs.realpathSync(inFlightPath);
  assert.ok(
    rawB.turnSnapshots.get(interruptedTurnId)?.has(canonicalInFlight),
    '_capturePostTurnSnapshots must NOT prune an in-flight write entry'
  );

  releaseEditorWrite();
  await inFlightTurnP;
  rawB.client.writeOpenEditorText = origWriteOpenEditor;

  const hist = manager._pathWriteHistory.get(canonicalInFlight) || [];
  assert.ok(
    hist.some((rec) => rec.localId === idB && rec.turnId === interruptedTurnId && !rec.undone),
    '_pathWriteHistory must preserve non-null interruptedTurnId across async writeOpenEditorText'
  );
  await manager.undoTurnChanges(idB, interruptedTurnId);
  assert.equal(fs.readFileSync(inFlightPath, 'utf8'), 'ORIG_INFLIGHT\n', 'Undo must restore beforeContent for write finished after turn interrupt');
});

test('Codex P1 [crash-recovery] restores hibernated/disconnected session context via session/resume or local_handoff across sendPrompt, Mission Control panes, and keeps newSession fresh', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-codex-p1-restore-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  const rpcLogPath = path.join(base, 'rpc-log.jsonl');
  const loggingAgentScript = path.join(base, 'logging-agent.cjs');
  fs.writeFileSync(loggingAgentScript, `'use strict';
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 1;
const knownSessions = new Set();
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function logRpc(entry) { fs.appendFileSync(${JSON.stringify(rpcLogPath)}, JSON.stringify(entry) + '\\n', 'utf8'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const canResume = process.env.MOCK_RESUME === '1';
    const canLoad = process.env.MOCK_LOAD === '1';
    send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: process.env.MOCK_LABEL || 'LogMock', version: '1.0.0' },
        agentCapabilities: {
          loadSession: canLoad,
          sessionCapabilities: {
            resume: canResume ? {} : undefined,
            close: {},
          },
        },
      },
    });
    return;
  }
  logRpc({ label: process.env.MOCK_LABEL || '', method, params });
  if (method === 'session/new') {
    const sid = (process.env.MOCK_LABEL || 's') + '-sess-' + (seq++) + '-' + process.pid;
    knownSessions.add(sid);
    send({ jsonrpc: '2.0', id, result: { sessionId: sid } });
    return;
  }
  if (method === 'session/resume' || method === 'session/load') {
    send({ jsonrpc: '2.0', id, result: { sessionId: params.sessionId } });
    return;
  }
  if (method === 'session/close') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }
  if (method === 'session/prompt') {
    const txt = (params.prompt || []).map((b) => b.text || '').join('\\n');
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply:' + txt.slice(0, 30) } } },
    });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');

  const readRpcLog = () =>
    fs.existsSync(rpcLogPath)
      ? fs.readFileSync(rpcLogPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];

  const sbPosted = [];
  const mcPosted = [];
  let sbListener = null;
  let mcListener = null;
  const mockVscode = {
    ViewColumn: { One: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            const k = String(key || '').replace(/^kucode\./, '');
            if (k === 'acp.defaultAgent') return { defaultValue: 'resumable', globalValue: 'resumable' };
            if (k === 'acp.permissionMode') return { defaultValue: 'ask', globalValue: 'ask' };
            if (k === 'acp.maxConcurrentSessions') return { defaultValue: 1, globalValue: 1 };
            if (k === 'acp.agents') {
              return {
                defaultValue: {},
                globalValue: {
                  resumable: {
                    label: 'ResumableAgent',
                    command: process.execPath,
                    args: [loggingAgentScript],
                    env: { MOCK_LABEL: 'resumable', MOCK_RESUME: '1', MOCK_LOAD: '0' },
                  },
                  noresume: {
                    label: 'NoResumeAgent',
                    command: process.execPath,
                    args: [loggingAgentScript],
                    env: { MOCK_LABEL: 'noresume', MOCK_RESUME: '0', MOCK_LOAD: '0' },
                  },
                },
              };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: {
      activeTextEditor: null,
      showInformationMessage() {},
      showErrorMessage() {},
      createWebviewPanel() {
        return {
          disposed: false,
          webview: {
            cspSource: 'vscode-webview://mc',
            html: '',
            options: {},
            postMessage(m) { mcPosted.push(m); },
            onDidReceiveMessage(fn) { mcListener = fn; return { dispose() {} }; },
          },
          onDidChangeViewState() { return { dispose() {} }; },
          onDidDispose() { return { dispose() {} }; },
          reveal() {},
          dispose() { this.disposed = true; },
        };
      },
    },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager, AcpChatViewProvider, AcpMissionControlPanel } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'sessions.json') });
  const provider = new AcpChatViewProvider({ sessionManager: manager });
  const mc = new AcpMissionControlPanel({ sessionManager: manager });
  t.after(async () => {
    mc.dispose();
    await provider.dispose();
    await manager.dispose();
  });

  provider.resolveWebviewView({
    visible: true,
    webview: {
      cspSource: 'vscode-webview://sb',
      html: '',
      options: {},
      postMessage(m) { sbPosted.push(m); },
      onDidReceiveMessage(fn) { sbListener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  // Part 1: Resumable agent evicted via pool cap=1 -> focusSession + sendPrompt must issue session/resume with origRemoteId
  const s1Id = provider._ensureFocusedSessionId();
  await provider._handleWebviewMessage({ type: 'sendPrompt', text: 'Remember ALPHA_42' });
  const origRemoteId = manager.getSessionSnapshot(s1Id).remoteSessionId;
  assert.ok(origRemoteId, 'Session 1 must acquire a remoteSessionId');

  // Create & focus Session 2 so Session 1 is no longer visible-protected and gets evicted on connect
  const s2 = await manager.createSession({ agentId: 'noresume', focus: true });
  await manager.connectSession(s2.localId);
  assert.equal(manager.getSessionSnapshot(s1Id).connected, false, 'Session 1 must be evicted by pool cap 1');

  const resumeCountBefore = readRpcLog().filter((e) => e.label === 'resumable' && e.method === 'session/resume').length;
  await provider.focusSession(s1Id);
  await provider._handleWebviewMessage({ type: 'sendPrompt', text: 'Followup after eviction' });
  const resumeLogs = readRpcLog().filter((e) => e.label === 'resumable' && e.method === 'session/resume');
  assert.equal(resumeLogs.length, resumeCountBefore + 1, 'sendPrompt on evicted resumable session must issue session/resume');
  assert.equal(resumeLogs[resumeLogs.length - 1].params.sessionId, origRemoteId);
  assert.equal(manager.getSessionSnapshot(s1Id).remoteSessionId, origRemoteId);

  // Part 2: Non-resumable agent evicted -> Mission Control setPaneSession + sendPromptToPane must inject one-shot local_handoff context
  const s3 = await manager.createSession({ agentId: 'noresume', focus: true });
  await manager.sendPrompt(s3.localId, 'Remember BETA_99');

  const s4 = await manager.createSession({ agentId: 'resumable', focus: true });
  await manager.connectSession(s4.localId);
  assert.equal(manager.getSessionSnapshot(s3.localId).connected, false, 'Session 3 must be evicted by pool cap 1');

  // Move Sidebar focus onto already-disconnected s1 so s4 is no longer visible-protected when MC opens s3 under cap=1
  await provider.focusSession(s1Id);
  await mc.openOrReveal({ mode: 'single' });
  await mcListener({ type: 'setPaneSession', paneIndex: 0, localId: s3.localId });
  await mcListener({ type: 'sendPromptToPane', localId: s3.localId, text: 'Continue in MC' });
  await mcListener({ type: 'sendPromptToPane', localId: s3.localId, text: 'Second in MC' });

  const noresumePrompts = readRpcLog().filter((e) => e.label === 'noresume' && e.method === 'session/prompt');
  const mcFirstPromptText = (noresumePrompts[noresumePrompts.length - 2].params.prompt || []).map((b) => b.text || '').join('\n');
  const mcSecondPromptText = (noresumePrompts[noresumePrompts.length - 1].params.prompt || []).map((b) => b.text || '').join('\n');
  assert.match(mcFirstPromptText, /\[Previous conversation context\]/, 'First prompt after hibernation without resume/load must inject handoff context');
  assert.match(mcFirstPromptText, /Remember BETA_99/, 'Handoff context must carry prior transcript');
  assert.equal(mcSecondPromptText.includes('[Previous conversation context]'), false, 'Handoff context must only be injected once');

  // Closing MC releases pane lock so we can test Sidebar newSession cleanly
  mc.dispose();
  const resumeBeforeNew = readRpcLog().filter((e) => e.label === 'resumable' && e.method === 'session/resume').length;
  const newBeforeNew = readRpcLog().filter((e) => e.label === 'resumable' && e.method === 'session/new').length;
  await provider.focusSession(s1Id);
  await sbListener({ type: 'newSession' });
  const newS1Id = provider.focusedSessionId;
  assert.notEqual(newS1Id, s1Id, 'newSession must allocate a fresh localId rather than mutating old session in-place');
  const resumeAfterNew = readRpcLog().filter((e) => e.label === 'resumable' && e.method === 'session/resume').length;
  const newAfterNew = readRpcLog().filter((e) => e.label === 'resumable' && e.method === 'session/new').length;
  assert.equal(resumeAfterNew, resumeBeforeNew, 'newSession must NOT resume old remoteSessionId');
  assert.equal(newAfterNew, newBeforeNew + 1, 'newSession must start a fresh session/new');
  assert.equal(manager._sessions.get(newS1Id).pendingHandoffContext, '', 'newSession must leave pendingHandoffContext empty');
  await provider._handleWebviewMessage({ type: 'sendPrompt', text: 'Fresh session prompt' });
  const s1History = manager.sessionStore.getSession(s1Id);
  const newS1History = manager.sessionStore.getSession(newS1Id);
  assert.ok(s1History && s1History.turns.some((turn) => String(turn.userText || '').includes('Remember ALPHA_42')), 'Old session History transcript must survive newSession');
  assert.equal(s1History.turns.some((turn) => String(turn.userText || '').includes('Fresh session prompt')), false, 'Old session History must not be overwritten by prompts in new session');
  assert.ok(newS1History && newS1History.turns.some((turn) => String(turn.userText || '').includes('Fresh session prompt')), 'New session prompt must persist under new localId');

  // Shared-manager AcpChatViewProvider.dispose() clears _sidebarVisible, and MC forkSession unpins replaced session so sendPromptToPane under cap=1 succeeds
  await provider.dispose();
  assert.equal(manager._sidebarVisible, false, 'AcpChatViewProvider.dispose with shared manager must clear _sidebarVisible');
  const mc2 = new AcpMissionControlPanel({ sessionManager: manager });
  t.after(() => mc2.dispose());
  await mc2.openOrReveal({ mode: 'single', focusSessionId: newS1Id });
  assert.equal(manager._missionControlPaneIds.includes(newS1Id), true);
  await mcListener({ type: 'forkSession', localId: newS1Id, targetAgentId: 'noresume' });
  const forkedId = mc2.paneSessionIds[0];
  assert.notEqual(forkedId, newS1Id);
  assert.deepEqual(manager._missionControlPaneIds, [forkedId], 'MC forkSession must unpin replaced session in _missionControlPaneIds');
  await mcListener({ type: 'sendPromptToPane', localId: forkedId, text: 'Prompt forked pane under cap=1' });
  assert.equal(manager.getSessionSnapshot(newS1Id).connected, false, 'Replaced newS1Id must be evicted when forked pane connects under cap=1');
  assert.equal(manager.getSessionSnapshot(forkedId).connected, true, 'Forked pane must connect cleanly without POOL_CAPACITY_EXCEEDED');
});

test('Codex P1 Round 2 [newSession-history & mc-drafts] preserves History on newSession and preserves Mission Control pane & launcher drafts across background refreshes', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-codex-r2-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });
  const scriptPath = createHubMockAgentScript(base);

  let sbListener = null;
  let mcListener = null;
  const sbPosted = [];
  const mcPosted = [];
  const mockVscode = {
    ViewColumn: { One: 1 },
    ConfigurationTarget: { Global: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            const k = String(key || '').replace(/^kucode\./, '');
            if (k === 'acp.defaultAgent') return { defaultValue: 'alpha', globalValue: 'alpha' };
            if (k === 'acp.permissionMode') return { defaultValue: 'ask', globalValue: 'ask' };
            if (k === 'acp.maxConcurrentSessions') return { defaultValue: 4, globalValue: 4 };
            if (k === 'acp.agents') {
              return {
                defaultValue: {},
                globalValue: {
                  alpha: { label: 'Alpha', command: process.execPath, args: [scriptPath], env: { MOCK_LABEL: 'Alpha' } },
                  beta: { label: 'Beta', command: process.execPath, args: [scriptPath], env: { MOCK_LABEL: 'Beta' } },
                },
              };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: {
      activeTextEditor: null,
      showInformationMessage() {},
      showErrorMessage() {},
      createWebviewPanel() {
        return {
          visible: true,
          disposed: false,
          webview: {
            cspSource: 'vscode-webview://mc',
            html: '',
            options: {},
            postMessage(m) { mcPosted.push(m); },
            onDidReceiveMessage(fn) { mcListener = fn; return { dispose() {} }; },
          },
          onDidChangeViewState() { return { dispose() {} }; },
          onDidDispose() { return { dispose() {} }; },
          reveal() {},
          dispose() { this.disposed = true; },
        };
      },
    },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager, AcpChatViewProvider, AcpMissionControlPanel } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'sessions.json') });
  const provider = new AcpChatViewProvider({ sessionManager: manager });
  const mc = new AcpMissionControlPanel({ sessionManager: manager });
  t.after(async () => {
    mc.dispose();
    await provider.dispose();
    await manager.dispose();
  });

  provider.resolveWebviewView({
    visible: true,
    webview: {
      cspSource: 'vscode-webview://sb',
      html: '',
      options: {},
      postMessage(m) { sbPosted.push(m); },
      onDidReceiveMessage(fn) { sbListener = fn; return { dispose() {} }; },
    },
    onDidDispose() { return { dispose() {} }; },
    show() {},
  });

  // Part A: newSession preserves previous History entry, inherits session permissionMode, and avoids orphan empty records on repeated newSession
  const s1Id = provider._ensureFocusedSessionId();
  await sbListener({ type: 'setPermissionMode', mode: 'auto', persist: false });
  await sbListener({ type: 'sendPrompt', text: 'First task for history' });
  const s1StoredBefore = manager.sessionStore.getSession(s1Id);
  assert.ok(s1StoredBefore && s1StoredBefore.turns.some((x) => x.userText === 'First task for history'));

  await sbListener({ type: 'newSession' });
  const transientId = provider.focusedSessionId;
  assert.notEqual(transientId, s1Id);
  assert.equal(manager.getSessionSnapshot(transientId).permissionMode, 'auto');

  // Second consecutive newSession while transientId has no turns/title/draft -> cleans up empty transientId
  await sbListener({ type: 'newSession' });
  const s2Id = provider.focusedSessionId;
  assert.notEqual(s2Id, transientId);
  assert.notEqual(s2Id, s1Id);
  assert.equal(manager._sessions.has(transientId), false, 'Consecutive newSession should clean up unused empty transient session');
  assert.equal(manager.getSessionSnapshot(s2Id).permissionMode, 'auto', 'newSession must preserve session-only permissionMode');

  await sbListener({ type: 'sendPrompt', text: 'Second independent task' });
  const s1StoredAfter = manager.sessionStore.getSession(s1Id);
  const s2StoredAfter = manager.sessionStore.getSession(s2Id);
  assert.ok(s1StoredAfter && s1StoredAfter.turns.some((x) => x.userText === 'First task for history'), 's1 History must remain intact after prompting on s2');
  assert.equal(s1StoredAfter.turns.some((x) => x.userText === 'Second independent task'), false);
  assert.ok(s2StoredAfter && s2StoredAfter.turns.some((x) => x.userText === 'Second independent task'));

  // Verify Mission Control _handleMessage handles updateDraft & clears draftText on sendPromptToPane
  await mc.openOrReveal({ mode: 'split', focusSessionId: s2Id });
  assert.equal(typeof mcListener, 'function');
  await mcListener({ type: 'updateDraft', localId: s2Id, text: 'Persisted MC draft' });
  assert.equal(manager.getSessionSnapshot(s2Id).draftText, 'Persisted MC draft');
  await mcListener({ type: 'sendPromptToPane', localId: s2Id, text: 'Persisted MC draft' });
  assert.equal(manager.getSessionSnapshot(s2Id).draftText, '');

  // Part B: Mission Control Webview DOM preserves composer <input>, launcher <input>, and per-session drafts across background refreshes
  function runMcDom(html) {
    const scriptMatch = html.match(/<script[^>]*>([\s\S]*?)<\/script>/i);
    assert.ok(scriptMatch);
    const elementsById = new Map();
    const makeNode = (tagName, id = '') => {
      const classes = new Set();
      const listeners = new Map();
      let textVal = '';
      const node = {
        tagName: String(tagName || 'DIV').toUpperCase(),
        id,
        value: '',
        placeholder: '',
        title: '',
        disabled: false,
        checked: false,
        open: false,
        scrollTop: 0,
        scrollHeight: 0,
        clientHeight: 0,
        parentNode: null,
        childNodes: [],
        children: [],
        options: [],
        dataset: {},
        classList: {
          add(...cs) { cs.forEach((c) => classes.add(c)); },
          remove(...cs) { cs.forEach((c) => classes.delete(c)); },
          contains(c) { return classes.has(c); },
          toggle(c, f) { const n = f === undefined ? !classes.has(c) : Boolean(f); if (n) classes.add(c); else classes.delete(c); return n; },
        },
        get className() { return Array.from(classes).join(' '); },
        set className(v) { classes.clear(); String(v || '').split(/\s+/).filter(Boolean).forEach((c) => classes.add(c)); },
        get textContent() { return this.childNodes.length === 0 ? textVal : this.childNodes.map((c) => c.textContent || '').join(''); },
        set textContent(v) { textVal = String(v ?? ''); this.childNodes = []; this.children = []; },
        setAttribute() {},
        getAttribute() { return null; },
        appendChild(child) {
          if (!child) return child;
          child.parentNode = this;
          this.childNodes.push(child);
          if (child.tagName !== '#TEXT') {
            this.children.push(child);
            if (this.tagName === 'SELECT' && child.tagName === 'OPTION') this.options.push(child);
          }
          return child;
        },
        addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, []); listeners.get(type).push(fn); },
        dispatchEvent(ev) {
          const t = typeof ev === 'string' ? ev : ev.type;
          const obj = typeof ev === 'object' ? { preventDefault() {}, ...ev } : { type: t, preventDefault() {} };
          for (const fn of listeners.get(t) || []) fn(obj);
        },
        dispatchInput(val) {
          this.value = val;
          this.dispatchEvent({ type: 'input', target: this });
        },
        click() { this.dispatchEvent({ type: 'click' }); },
        focus() { sandbox.document.activeElement = this; },
      };
      if (id) elementsById.set(id, node);
      return node;
    };
    for (const m of html.matchAll(/<([a-z0-9]+)\b[^>]*id=["']([^"']+)["'][^>]*>/gi)) {
      makeNode(m[1], m[2]);
    }
    const posted = [];
    const windowListeners = new Map();
    const sandbox = {
      Date, Math, JSON, Array, String, Number, Boolean, RegExp, Map, Set, console,
      acquireVsCodeApi: () => ({ postMessage(m) { posted.push(m); } }),
      document: {
        activeElement: null,
        getElementById(id) { return elementsById.get(id) || makeNode('div', id); },
        createElement(tag) { return makeNode(tag); },
        createTextNode(txt) { const tn = makeNode('#TEXT'); tn.textContent = String(txt ?? ''); return tn; },
      },
      window: {
        addEventListener(type, fn) { if (!windowListeners.has(type)) windowListeners.set(type, []); windowListeners.get(type).push(fn); },
      },
    };
    vm.runInNewContext(scriptMatch[1], sandbox);
    return {
      sandbox,
      elementsById,
      posted,
      deliver(data) { for (const fn of windowListeners.get('message') || []) fn({ data }); },
      findAll(root, pred) {
        const res = [];
        (function walk(n) {
          if (pred(n)) res.push(n);
          for (const c of n.children || []) walk(c);
        })(root);
        return res;
      },
    };
  }

  const mcDom = runMcDom(mc.buildMissionControlHtml({ cspSource: 'vscode-webview://mc' }));
  const makeState = (paneIds, sessions, waitingItems = []) => ({
    type: 'missionControlState',
    paneCount: 2,
    paneSessionIds: paneIds,
    agents: [{ id: 'alpha', label: 'Alpha', installed: true }, { id: 'beta', label: 'Beta', installed: true }],
    fleet: { maxConcurrentSessions: 4, liveCount: 2, waitingCount: waitingItems.length, runningCount: 1, sessions, waitingItems },
    paneDetails: Object.fromEntries(sessions.map((s) => [s.localId, s])),
  });

  mcDom.deliver(makeState(['s-a', 's-b'], [
    { localId: 's-a', agentId: 'alpha', title: 'Task A', state: 'idle', connected: true, turns: [] },
    { localId: 's-b', agentId: 'beta', title: 'Task B', state: 'running', connected: true, turns: [] },
  ]));

  const mcPanes = mcDom.elementsById.get('mcPanes');
  const pane0 = mcPanes.children[0];
  const pane0Composer = mcDom.findAll(pane0, (n) => n.classList.contains('mc-pane-composer'))[0];
  const pane0Input = mcDom.findAll(pane0Composer, (n) => n.tagName === 'INPUT')[0];
  const pane0SendBtn = mcDom.findAll(pane0Composer, (n) => n.tagName === 'BUTTON')[0];
  assert.ok(pane0Input && pane0SendBtn);

  const mcLaunchList = mcDom.elementsById.get('mcLaunchList');
  const launcherInput0 = mcDom.findAll(mcLaunchList.children[0], (n) => n.tagName === 'INPUT')[0];
  assert.ok(launcherInput0);

  // Focus and type unsent drafts into pane 0 composer and launcher row 0
  pane0Input.focus();
  pane0Input.dispatchInput('Unsent draft in pane A');
  assert.ok(mcDom.posted.some((m) => m.type === 'updateDraft' && m.localId === 's-a' && m.text === 'Unsent draft in pane A'));
  launcherInput0.dispatchInput('Parallel task 1 draft');

  // Background session updates arrive while typing -> DOM elements & drafts MUST remain intact!
  mcDom.deliver(makeState(['s-a', 's-b'], [
    { localId: 's-a', agentId: 'alpha', title: 'Task A', state: 'idle', connected: true, turns: [] },
    { localId: 's-b', agentId: 'beta', title: 'Task B', state: 'awaiting_approval', connected: true, turns: [{ turnId: 't1', userText: 'Hi', blocks: [{ type: 'text', text: 'working' }] }] },
  ], [{
    localId: 's-b', agentId: 'beta', sessionTitle: 'Task B', permId: 'p1', title: 'Edit foo.js', options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
  }]));
  mcDom.deliver(makeState(['s-a', 's-b'], [
    { localId: 's-a', agentId: 'alpha', title: 'Task A', state: 'idle', connected: true, turns: [] },
    { localId: 's-b', agentId: 'beta', title: 'Task B', state: 'completed_unread', unread: true, connected: true, turns: [{ turnId: 't1', userText: 'Hi', blocks: [{ type: 'text', text: 'Done!' }] }] },
  ]));

  const pane0InputAfter = mcDom.findAll(mcPanes.children[0], (n) => n.tagName === 'INPUT')[0];
  const launcherInput0After = mcDom.findAll(mcLaunchList.children[0], (n) => n.tagName === 'INPUT')[0];
  assert.strictEqual(pane0InputAfter, pane0Input, 'Background missionControlState must NOT destroy/recreate pane composer <input>');
  assert.equal(pane0InputAfter.value, 'Unsent draft in pane A', 'Background missionControlState must preserve unsent pane draft');
  assert.strictEqual(launcherInput0After, launcherInput0, 'Background missionControlState must NOT destroy/recreate launcher <input>');
  assert.equal(launcherInput0After.value, 'Parallel task 1 draft', 'Background missionControlState must preserve launcher draft');

  // Switching pane 0 to s-b and back to s-a must preserve per-session draft for s-a
  mcDom.deliver(makeState(['s-b', 's-a'], [
    { localId: 's-a', agentId: 'alpha', title: 'Task A', state: 'idle', connected: true, turns: [] },
    { localId: 's-b', agentId: 'beta', title: 'Task B', state: 'idle', connected: true, turns: [] },
  ]));
  assert.equal(pane0Input.value, '', 'Switching pane 0 to s-b clears s-b empty composer');
  mcDom.deliver(makeState(['s-a', 's-b'], [
    { localId: 's-a', agentId: 'alpha', title: 'Task A', state: 'idle', connected: true, turns: [] },
    { localId: 's-b', agentId: 'beta', title: 'Task B', state: 'idle', connected: true, turns: [] },
  ]));
  assert.equal(pane0Input.value, 'Unsent draft in pane A', 'Switching pane 0 back to s-a must restore s-a draft');

  // Sending clears draft and stays empty on subsequent state refresh
  pane0SendBtn.click();
  assert.ok(mcDom.posted.some((m) => m.type === 'sendPromptToPane' && m.localId === 's-a' && m.text === 'Unsent draft in pane A'));
  assert.equal(pane0Input.value, '');
  mcDom.deliver(makeState(['s-a', 's-b'], [
    { localId: 's-a', agentId: 'alpha', title: 'Task A', state: 'running', connected: true, turns: [] },
    { localId: 's-b', agentId: 'beta', title: 'Task B', state: 'idle', connected: true, turns: [] },
  ]));
  assert.equal(pane0Input.value, '');

  // IME guards (compositionstart, isComposing, keyCode=229) & Shift+Enter must NOT submit; compositionend + Enter submits
  pane0Input.focus();
  pane0Input.dispatchInput('日本語入力中');
  const sendsBeforeIme = mcDom.posted.filter((m) => m.type === 'sendPromptToPane').length;
  pane0Input.dispatchEvent({ type: 'compositionstart' });
  pane0Input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, keyCode: 13 });
  assert.equal(mcDom.posted.filter((m) => m.type === 'sendPromptToPane').length, sendsBeforeIme, 'Enter during active IME composition must not send');
  pane0Input.dispatchEvent({ type: 'compositionend' });
  pane0Input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: true, keyCode: 13 });
  pane0Input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, keyCode: 229 });
  pane0Input.dispatchEvent({ type: 'keydown', key: 'Enter', shiftKey: true, isComposing: false, keyCode: 13 });
  assert.equal(mcDom.posted.filter((m) => m.type === 'sendPromptToPane').length, sendsBeforeIme, 'isComposing / keyCode=229 / Shift+Enter must not send');
  pane0Input.dispatchEvent({ type: 'keydown', key: 'Enter', isComposing: false, keyCode: 13 });
  assert.equal(mcDom.posted.filter((m) => m.type === 'sendPromptToPane').length, sendsBeforeIme + 1, 'Plain Enter after compositionend must send');
  assert.equal(pane0Input.value, '');

  // Same session across both split panes -> sibling sync + 2->1 collapse preserves draft; cleared prefillPrompt must not resurrect
  mcDom.deliver({
    type: 'missionControlState',
    paneCount: 2,
    paneSessionIds: ['s-prefill', 's-prefill'],
    agents: [{ id: 'alpha', label: 'Alpha', installed: true }],
    fleet: {
      maxConcurrentSessions: 4, liveCount: 1, waitingCount: 0, runningCount: 0,
      sessions: [{ localId: 's-prefill', agentId: 'alpha', title: 'Handoff', state: 'idle', connected: true, prefillPrompt: 'Initial handoff text', turns: [] }],
      waitingItems: [],
    },
    paneDetails: {
      's-prefill': { localId: 's-prefill', agentId: 'alpha', title: 'Handoff', state: 'idle', connected: true, prefillPrompt: 'Initial handoff text', turns: [] },
    },
  });
  const pane1Input = mcDom.findAll(mcPanes.children[1], (n) => n.tagName === 'INPUT')[0];
  assert.equal(pane0Input.value, 'Initial handoff text');
  assert.equal(pane1Input.value, 'Initial handoff text');

  // Edit in pane 0 syncs sibling pane 1 and survives collapsing back to 1-Pane
  pane0Input.focus();
  pane0Input.dispatchInput('Edited shared draft');
  assert.equal(pane1Input.value, 'Edited shared draft', 'Sibling pane bound to same session must stay synced');
  mcDom.deliver({
    type: 'missionControlState',
    paneCount: 1,
    paneSessionIds: ['s-prefill'],
    agents: [{ id: 'alpha', label: 'Alpha', installed: true }],
    fleet: {
      maxConcurrentSessions: 4, liveCount: 1, waitingCount: 0, runningCount: 0,
      sessions: [{ localId: 's-prefill', agentId: 'alpha', title: 'Handoff', state: 'idle', connected: true, prefillPrompt: 'Initial handoff text', turns: [] }],
      waitingItems: [],
    },
    paneDetails: {
      's-prefill': { localId: 's-prefill', agentId: 'alpha', title: 'Handoff', state: 'idle', connected: true, prefillPrompt: 'Initial handoff text', turns: [] },
    },
  });
  assert.equal(pane0Input.value, 'Edited shared draft', 'Collapsing 2-Pane -> 1-Pane must preserve edited shared draft');

  // Clearing prefill draft & blurring must keep '' even if background refresh still carries prefillPrompt
  pane0Input.dispatchInput('');
  mcDom.sandbox.document.activeElement = null;
  mcDom.deliver({
    type: 'missionControlState',
    paneCount: 1,
    paneSessionIds: ['s-prefill'],
    agents: [{ id: 'alpha', label: 'Alpha', installed: true }],
    fleet: {
      maxConcurrentSessions: 4, liveCount: 1, waitingCount: 0, runningCount: 0,
      sessions: [{ localId: 's-prefill', agentId: 'alpha', title: 'Handoff', state: 'idle', connected: true, prefillPrompt: 'Initial handoff text', turns: [] }],
      waitingItems: [],
    },
    paneDetails: {
      's-prefill': { localId: 's-prefill', agentId: 'alpha', title: 'Handoff', state: 'idle', connected: true, prefillPrompt: 'Initial handoff text', turns: [] },
    },
  });
  assert.equal(pane0Input.value, '', 'Explicitly cleared draft must not resurrect stale prefillPrompt on blur+refresh');
});

test('Codex P1 Round 3 [lock-dag] rejects whole-turn Undo on A->B->A interleaved writes, external mid-turn edits, and ABA mid-turn writes while allowing clean multi-write Undo and B-undo recovery', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-codex-r3-aba-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  const agentScript = path.join(base, 'interleave-agent.cjs');
  fs.writeFileSync(agentScript, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReq = 1;
let sessSeq = 1;
const pending = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function callClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = 'il-' + (nextReq++);
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && !msg.method) {
    const h = pending.get(msg.id);
    if (h) { pending.delete(msg.id); if (msg.error) h.reject(new Error(msg.error.message || 'err')); else h.resolve(msg.result); }
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentInfo: { name: 'InterleaveMock', version: '1.0.0' }, agentCapabilities: {} } });
    return;
  }
  if (method === 'session/new') {
    send({ jsonrpc: '2.0', id, result: { sessionId: 'il-sess-' + (sessSeq++) } });
    return;
  }
  if (method === 'session/prompt') {
    const txt = (params.prompt || []).map((b) => b.text || '').join('\\n');
    const twoMatch = txt.match(/WRITE_TWO:([^:]+):([^:]+):([^:]+):([^\\s]+)/);
    if (twoMatch) {
      const target = path.isAbsolute(twoMatch[1]) ? twoMatch[1] : path.join(process.cwd(), twoMatch[1]);
      await callClient('fs/write_text_file', { sessionId: params.sessionId, path: target, content: twoMatch[2] + '\\n' });
      const flag = twoMatch[3];
      while (!fs.existsSync(flag)) await new Promise((r) => setTimeout(r, 15));
      await callClient('fs/write_text_file', { sessionId: params.sessionId, path: target, content: twoMatch[4] + '\\n' });
    }
    const oneMatch = txt.match(/WRITE1:([^:]+):([^\\s]+)/);
    if (oneMatch) {
      const target = path.isAbsolute(oneMatch[1]) ? oneMatch[1] : path.join(process.cwd(), oneMatch[1]);
      await callClient('fs/write_text_file', { sessionId: params.sessionId, path: target, content: oneMatch[2] + '\\n' });
    }
    send({ jsonrpc: '2.0', id: undefined, method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');

  const mockVscode = {
    ViewColumn: { One: 1 },
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            const k = String(key || '').replace(/^kucode\./, '');
            if (k === 'acp.defaultAgent') return { defaultValue: 'alpha', globalValue: 'alpha' };
            if (k === 'acp.permissionMode') return { defaultValue: 'allowAll', globalValue: 'allowAll' };
            if (k === 'acp.maxConcurrentSessions') return { defaultValue: 4, globalValue: '4' };
            if (k === 'acp.agents') {
              return {
                defaultValue: {},
                globalValue: {
                  alpha: { label: 'Alpha', command: process.execPath, args: [agentScript], env: {} },
                  beta: { label: 'Beta', command: process.execPath, args: [agentScript], env: {} },
                },
              };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'sessions.json') });
  t.after(async () => { await manager.dispose(); });

  const sA = await manager.createSession({ agentId: 'alpha', permissionMode: 'allowAll', focus: true });
  const sB = await manager.createSession({ agentId: 'beta', permissionMode: 'allowAll', focus: false });
  const idA = sA.localId;
  const idB = sB.localId;
  await manager.connectSession(idA);
  await manager.connectSession(idB);

  const lastTurnId = (id) => {
    const turns = manager.getSessionSnapshot(id).turns;
    return turns[turns.length - 1].id;
  };

  // Case 1: A -> B -> A cross-session interleave (exact Codex P1 4817402751 repro)
  const file1 = path.join(workspace, 'case1.txt');
  fs.writeFileSync(file1, 'ORIG\n', 'utf8');
  const flag1 = path.join(base, 'c1.flag');
  const pA1 = manager.sendPrompt(idA, `WRITE_TWO:${file1}:A1:${flag1}:A1+B+A2`);
  await waitFor(() => fs.readFileSync(file1, 'utf8') === 'A1\n', { label: 'case1 A1' });
  await manager.sendPrompt(idB, `WRITE1:${file1}:A1+B`);
  assert.equal(fs.readFileSync(file1, 'utf8'), 'A1+B\n');
  const turnB1 = lastTurnId(idB);
  fs.writeFileSync(flag1, 'go', 'utf8');
  await pA1;
  const turnA1 = lastTurnId(idA);
  assert.equal(fs.readFileSync(file1, 'utf8'), 'A1+B+A2\n');

  await assert.rejects(() => manager.undoTurnChanges(idA, turnA1), (e) => e instanceof Error && e.message.length > 0, 'Case 1: undo(A) must reject when B wrote between A writes');
  assert.equal(fs.readFileSync(file1, 'utf8'), 'A1+B+A2\n', 'Case 1: B work must not be deleted by undo(A)');
  await assert.rejects(() => manager.undoTurnChanges(idB, turnB1), (e) => e instanceof Error && e.message.length > 0, 'Case 1: undo(B) must reject after A second write');
  assert.equal(fs.readFileSync(file1, 'utf8'), 'A1+B+A2\n');

  // Case 2: A(SAME) -> B(SAME identical bytes ABA) -> A(V2)
  const file2 = path.join(workspace, 'case2.txt');
  fs.writeFileSync(file2, 'ORIG_ABA\n', 'utf8');
  const flag2 = path.join(base, 'c2.flag');
  const pA2 = manager.sendPrompt(idA, `WRITE_TWO:${file2}:SAME:${flag2}:V2`);
  await waitFor(() => fs.readFileSync(file2, 'utf8') === 'SAME\n', { label: 'case2 SAME' });
  await manager.sendPrompt(idB, `WRITE1:${file2}:SAME`);
  fs.writeFileSync(flag2, 'go', 'utf8');
  await pA2;
  const turnA2 = lastTurnId(idA);
  assert.equal(fs.readFileSync(file2, 'utf8'), 'V2\n');
  await assert.rejects(() => manager.undoTurnChanges(idA, turnA2), (e) => e instanceof Error && e.message.length > 0, 'Case 2: undo(A) must reject on identical-bytes ABA mid-turn interleave');
  assert.equal(fs.readFileSync(file2, 'utf8'), 'V2\n');

  // Case 3: A(A1) -> external manual disk edit -> A(MANUAL_EDIT+A2)
  const file3 = path.join(workspace, 'case3.txt');
  fs.writeFileSync(file3, 'ORIG_EXT\n', 'utf8');
  const flag3 = path.join(base, 'c3.flag');
  const pA3 = manager.sendPrompt(idA, `WRITE_TWO:${file3}:A1:${flag3}:MANUAL_EDIT+A2`);
  await waitFor(() => fs.readFileSync(file3, 'utf8') === 'A1\n', { label: 'case3 A1' });
  fs.writeFileSync(file3, 'MANUAL_EDIT\n', 'utf8');
  fs.writeFileSync(flag3, 'go', 'utf8');
  await pA3;
  const turnA3 = lastTurnId(idA);
  assert.equal(fs.readFileSync(file3, 'utf8'), 'MANUAL_EDIT+A2\n');
  await assert.rejects(() => manager.undoTurnChanges(idA, turnA3), (e) => e instanceof Error && e.message.length > 0, 'Case 3: undo(A) must reject when external edit happened mid-turn');
  assert.equal(fs.readFileSync(file3, 'utf8'), 'MANUAL_EDIT+A2\n');

  // Case 4: Clean same-turn multi-write A(STEP1) -> A(STEP2) -> undo succeeds & restores ORIG_CLEAN
  const file4 = path.join(workspace, 'case4.txt');
  fs.writeFileSync(file4, 'ORIG_CLEAN\n', 'utf8');
  const flag4 = path.join(base, 'c4.flag');
  const pA4 = manager.sendPrompt(idA, `WRITE_TWO:${file4}:STEP1:${flag4}:STEP2`);
  await waitFor(() => fs.readFileSync(file4, 'utf8') === 'STEP1\n', { label: 'case4 STEP1' });
  fs.writeFileSync(flag4, 'go', 'utf8');
  await pA4;
  const turnA4 = lastTurnId(idA);
  assert.equal(fs.readFileSync(file4, 'utf8'), 'STEP2\n');
  await manager.undoTurnChanges(idA, turnA4);
  assert.equal(fs.readFileSync(file4, 'utf8'), 'ORIG_CLEAN\n', 'Case 4: clean same-turn multi-write must remain undoable');

  // Case 5: A(A1) -> B(B2) -> B undoes (restores A1) -> A(A3) -> undo(A) succeeds & restores ORIG_REC
  const file5 = path.join(workspace, 'case5.txt');
  fs.writeFileSync(file5, 'ORIG_REC\n', 'utf8');
  const flag5 = path.join(base, 'c5.flag');
  const pA5 = manager.sendPrompt(idA, `WRITE_TWO:${file5}:A1:${flag5}:A3`);
  await waitFor(() => fs.readFileSync(file5, 'utf8') === 'A1\n', { label: 'case5 A1' });
  await manager.sendPrompt(idB, `WRITE1:${file5}:B2`);
  const turnB5 = lastTurnId(idB);
  assert.equal(fs.readFileSync(file5, 'utf8'), 'B2\n');
  await manager.undoTurnChanges(idB, turnB5);
  assert.equal(fs.readFileSync(file5, 'utf8'), 'A1\n');
  fs.writeFileSync(flag5, 'go', 'utf8');
  await pA5;
  const turnA5 = lastTurnId(idA);
  assert.equal(fs.readFileSync(file5, 'utf8'), 'A3\n');
  await manager.undoTurnChanges(idA, turnA5);
  assert.equal(fs.readFileSync(file5, 'utf8'), 'ORIG_REC\n', 'Case 5: A->B->Undo(B)->A turn must remain undoable');
});

test('Codex P1 Round 3b [lock-dag] handles >256 evicted LIFO undo, aborted in-flight undo race + openDoc.save rollback, and clean openDoc vs disk divergence', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-codex-r3b-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'ws');
  fs.mkdirSync(workspace, { recursive: true });

  const agentScript = path.join(base, 'edge-agent.cjs');
  fs.writeFileSync(agentScript, `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReq = 1;
let sessSeq = 1;
const pending = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function callClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = 'ed-' + (nextReq++);
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id !== undefined && !msg.method) {
    const h = pending.get(msg.id);
    if (h) { pending.delete(msg.id); if (msg.error) h.reject(new Error(msg.error.message || 'err')); else h.resolve(msg.result); }
    return;
  }
  const { id, method, params } = msg;
  if (method === 'initialize') {
    send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentInfo: { name: 'EdgeMock', version: '1.0.0' }, agentCapabilities: {} } });
    return;
  }
  if (method === 'session/new') {
    send({ jsonrpc: '2.0', id, result: { sessionId: 'ed-sess-' + (sessSeq++) } });
    return;
  }
  if (method === 'session/prompt') {
    const txt = (params.prompt || []).map((b) => b.text || '').join('\\n');
    const manyMatch = txt.match(/WRITE_MANY:([^:]+):(\\d+):([^\\s]+)/);
    if (manyMatch) {
      const target = path.isAbsolute(manyMatch[1]) ? manyMatch[1] : path.join(process.cwd(), manyMatch[1]);
      const cnt = Number(manyMatch[2]);
      const tag = manyMatch[3];
      for (let i = 1; i <= cnt; i++) {
        await callClient('fs/write_text_file', { sessionId: params.sessionId, path: target, content: tag + '_' + i + '\\n' });
      }
    }
    const oneMatch = txt.match(/WRITE1:([^:]+):([^\\s]+)/);
    if (oneMatch) {
      const target = path.isAbsolute(oneMatch[1]) ? oneMatch[1] : path.join(process.cwd(), oneMatch[1]);
      try {
        await callClient('fs/write_text_file', { sessionId: params.sessionId, path: target, content: oneMatch[2] + '\\n' });
      } catch (err) {
        send({ jsonrpc: '2.0', id: undefined, method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ERR:' + err.message } } } });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
        return;
      }
    }
    send({ jsonrpc: '2.0', id: undefined, method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } } } });
    send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  }
});
`, 'utf8');

  class MockRange {
    constructor(s, e) { this.start = s; this.end = e; }
  }
  class MockWorkspaceEdit {
    constructor() { this.ops = []; }
    replace(uri, range, text) { this.ops.push({ uri, range, text }); }
  }
  const textDocs = [];
  const mockVscode = {
    ViewColumn: { One: 1 },
    Range: MockRange,
    WorkspaceEdit: MockWorkspaceEdit,
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: textDocs,
      async applyEdit(edit) {
        for (const op of edit.ops) {
          const doc = textDocs.find((d) => d.uri.fsPath === op.uri.fsPath);
          if (!doc) return false;
          doc._setText(op.text);
        }
        return true;
      },
      getConfiguration() {
        return {
          inspect(key) {
            const k = String(key || '').replace(/^kucode\./, '');
            if (k === 'acp.defaultAgent') return { defaultValue: 'a1', globalValue: 'a1' };
            if (k === 'acp.permissionMode') return { defaultValue: 'allowAll', globalValue: 'allowAll' };
            if (k === 'acp.maxConcurrentSessions') return { defaultValue: 6, globalValue: 6 };
            if (k === 'acp.agents') {
              return {
                defaultValue: {},
                globalValue: {
                  a1: { label: 'A1', command: process.execPath, args: [agentScript], env: {} },
                  b2: { label: 'B2', command: process.execPath, args: [agentScript], env: {} },
                  c3: { label: 'C3', command: process.execPath, args: [agentScript], env: {} },
                  d4: { label: 'D4', command: process.execPath, args: [agentScript], env: {} },
                },
              };
            }
            return undefined;
          },
          get() { return undefined; },
        };
      },
    },
    window: { activeTextEditor: null, showInformationMessage() {}, showErrorMessage() {} },
    env: { clipboard: { async writeText() {} } },
  };

  const { AcpSessionManager } = loadAcpWebviewWithMock(mockVscode);
  const manager = new AcpSessionManager({ storageFilePath: path.join(base, 'sessions.json') });
  t.after(async () => { await manager.dispose(); });

  const lastTurnId = (id) => {
    const turns = manager.getSessionSnapshot(id).turns;
    return turns[turns.length - 1].id;
  };

  // 1. >256 evicted writes across 4 distinct sessions (3+ evicted turns) -> rejects non-LIFO, then LIFO undo restores ORIG_EVICT cleanly
  const [sa, sb, sc, sd] = await Promise.all([
    manager.createSession({ agentId: 'a1', permissionMode: 'allowAll', focus: true }),
    manager.createSession({ agentId: 'b2', permissionMode: 'allowAll', focus: false }),
    manager.createSession({ agentId: 'c3', permissionMode: 'allowAll', focus: false }),
    manager.createSession({ agentId: 'd4', permissionMode: 'allowAll', focus: false }),
  ]);
  await Promise.all([
    manager.connectSession(sa.localId),
    manager.connectSession(sb.localId),
    manager.connectSession(sc.localId),
    manager.connectSession(sd.localId),
  ]);

  const evFile = path.join(workspace, 'evict256.txt');
  fs.writeFileSync(evFile, 'ORIG_EVICT\n', 'utf8');
  await manager.sendPrompt(sa.localId, `WRITE1:${evFile}:TURN_A`);
  const tA = lastTurnId(sa.localId);
  await manager.sendPrompt(sb.localId, `WRITE_MANY:${evFile}:260:TURN_B`);
  const tB = lastTurnId(sb.localId);
  await manager.sendPrompt(sc.localId, `WRITE_MANY:${evFile}:260:TURN_C`);
  const tC = lastTurnId(sc.localId);
  await manager.sendPrompt(sd.localId, `WRITE_MANY:${evFile}:260:TURN_D`);
  const tD = lastTurnId(sd.localId);
  assert.equal(fs.readFileSync(evFile, 'utf8'), 'TURN_D_260\n');

  await assert.rejects(() => manager.undoTurnChanges(sa.localId, tA), /別セッション|編集/);
  await assert.rejects(() => manager.undoTurnChanges(sb.localId, tB), /別セッション|編集/);
  await assert.rejects(() => manager.undoTurnChanges(sc.localId, tC), /別セッション|編集/);

  await manager.undoTurnChanges(sd.localId, tD);
  assert.equal(fs.readFileSync(evFile, 'utf8'), 'TURN_C_260\n');
  await manager.undoTurnChanges(sc.localId, tC);
  assert.equal(fs.readFileSync(evFile, 'utf8'), 'TURN_B_260\n');
  await manager.undoTurnChanges(sb.localId, tB);
  assert.equal(fs.readFileSync(evFile, 'utf8'), 'TURN_A\n');
  await manager.undoTurnChanges(sa.localId, tA);
  assert.equal(fs.readFileSync(evFile, 'utf8'), 'ORIG_EVICT\n', 'LIFO undo after >256 evicted writes across 4 turns must restore original content');

  // 2a. writeOpenEditorText rolls back mutated editor buffer when openDoc.save() throws
  const saveFailPath = path.join(workspace, 'save-fail.txt');
  fs.writeFileSync(saveFailPath, 'ORIG_EDITOR\n', 'utf8');
  let editorBuf = 'ORIG_EDITOR\n';
  const failDoc = {
    uri: { fsPath: saveFailPath },
    isDirty: false,
    getText() { return editorBuf; },
    positionAt(offset) { return offset; },
    _setText(t) { editorBuf = t; this.isDirty = true; },
    async save() { throw new Error('DISK_FULL'); },
  };
  textDocs.push(failDoc);
  await manager.sendPrompt(sa.localId, `WRITE1:${saveFailPath}:MUTATED_SHOULD_ROLLBACK`);
  assert.equal(failDoc.getText(), 'ORIG_EDITOR\n', 'openDoc buffer must roll back cleanly when openDoc.save() fails');
  assert.equal(fs.readFileSync(saveFailPath, 'utf8'), 'ORIG_EDITOR\n');
  textDocs.length = 0;

  // 2b. Aborted in-flight write while undoTurnChanges waits for path lock must NOT overwrite/unlink file
  const raceFile = path.join(workspace, 'abort-race.txt');
  fs.writeFileSync(raceFile, 'KEEP_ME\n', 'utf8');
  const rawA = manager._sessions.get(sa.localId);
  const origWriteOpen = rawA.client.writeOpenEditorText;
  let enterWrite;
  const enteredWrite = new Promise((r) => { enterWrite = r; });
  let releaseAbort;
  const abortGate = new Promise((r) => { releaseAbort = r; });
  rawA.client.writeOpenEditorText = async () => {
    enterWrite();
    await abortGate;
    throw new Error('ABORTED_WRITE');
  };
  const turnAbortP = manager.sendPrompt(sa.localId, `WRITE1:${raceFile}:NEVER_COMMITTED`);
  await enteredWrite;
  const raceTurnId = rawA.activeTurnId;
  // Simulate timeout/disconnect clearing isPrompting while in-flight write still holds path lock
  rawA.isPrompting = false;
  const undoRaceP = manager.undoTurnChanges(sa.localId, raceTurnId);
  releaseAbort();
  await turnAbortP;
  await undoRaceP;
  rawA.client.writeOpenEditorText = origWriteOpen;
  assert.equal(fs.readFileSync(raceFile, 'utf8'), 'KEEP_ME\n', 'Aborted in-flight write must never let concurrent undoTurnChanges overwrite or unlink disk file');

  // 3. Clean openDoc (isDirty === false) with stale buffer must NOT mask external disk edit
  const cleanFile = path.join(workspace, 'clean-doc.txt');
  fs.writeFileSync(cleanFile, 'INIT_DOC\n', 'utf8');
  let cleanBuf = 'INIT_DOC\n';
  const cleanDoc = {
    uri: { fsPath: cleanFile },
    isDirty: false,
    getText() { return cleanBuf; },
    positionAt(offset) { return offset; },
    _setText(t) { cleanBuf = t; },
    async save() { fs.writeFileSync(cleanFile, cleanBuf, 'utf8'); this.isDirty = false; return true; },
  };
  textDocs.push(cleanDoc);
  await manager.sendPrompt(sa.localId, `WRITE1:${cleanFile}:AGENT_WROTE`);
  const tClean = lastTurnId(sa.localId);
  assert.equal(cleanDoc.getText(), 'AGENT_WROTE\n');
  assert.equal(cleanDoc.isDirty, false);
  // External process writes on disk while cleanDoc buffer hasn't reloaded yet
  fs.writeFileSync(cleanFile, 'EXT_ON_DISK\n', 'utf8');
  await assert.rejects(() => manager.undoTurnChanges(sa.localId, tClean), /編集/);
  assert.equal(fs.readFileSync(cleanFile, 'utf8'), 'EXT_ON_DISK\n', 'External disk edit behind clean openDoc must reject undo');
});









