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


