'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, '../..');
const ASSETS_DIR = path.join(REPO_ROOT, 'android/app/src/main/assets');
const BOOT_HTML_PATH = path.join(ASSETS_DIR, 'boot.html');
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
const ANALYZER_PATH = path.join(
  REPO_ROOT,
  '.agents/skills/ship/scripts/analyze-flight-recorder.mjs'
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

function createMockVscode(options = {}) {
  const workspaceRoot = options.workspaceRoot || os.tmpdir();
  const executedCommands = [];
  const registeredCommands = new Map();
  const configUpdates = [];
  const snapshotProviders = new Map();
  const errorMessages = [];
  const infoMessages = [];
  const infoMessageCalls = [];
  let trusted = options.isTrusted !== undefined ? options.isTrusted : true;
  const defaultAgents = options.agents || {};
  const permInspect = options.permissionInspect || { defaultValue: 'ask', globalValue: 'ask' };
  const defaultAgentId = options.defaultAgent || Object.keys(defaultAgents)[0] || 'antigravity';
  const state = { webviewProvider: null };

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

  const Uri = {
    file(fsPath) {
      return {
        scheme: 'file',
        authority: '',
        path: fsPath,
        fsPath,
        toString() {
          return `file://${fsPath}`;
        },
      };
    },
    parse(str) {
      const u = new URL(str);
      return {
        scheme: u.protocol.replace(/:$/, ''),
        authority: u.host,
        path: decodeURIComponent(u.pathname),
        fsPath: decodeURIComponent(u.pathname),
        toString() {
          return str;
        },
      };
    },
  };

  const mockVscode = {
    StatusBarAlignment: { Left: 1, Right: 2 },
    ProgressLocation: { Notification: 15, SourceControl: 1, Window: 10 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    CodeActionKind: { QuickFix: { value: 'quickfix' }, Refactor: { value: 'refactor' } },
    CodeAction: class CodeAction {
      constructor(title, kind) {
        this.title = title;
        this.kind = kind;
      }
    },
    TreeItem: class TreeItem {
      constructor(label) {
        this.label = label;
      }
    },
    TreeItemCollapsibleState: { None: 0 },
    ThemeIcon: class ThemeIcon {
      constructor(id) {
        this.id = id;
      }
    },
    EventEmitter,
    Uri,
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
            if (norm === 'acp.defaultAgent') return { defaultValue: defaultAgentId, globalValue: defaultAgentId };
            if (norm === 'acp.permissionMode') return permInspect;
            if (norm === 'acp.agents') return { defaultValue: {}, globalValue: defaultAgents };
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
      onDidGrantWorkspaceTrust() {
        return { dispose() {} };
      },
      onDidChangeConfiguration() {
        return { dispose() {} };
      },
    },
    window: {
      activeTextEditor: options.activeTextEditor || undefined,
      visibleTextEditors: [],
      tabGroups: { all: [] },
      createStatusBarItem() {
        return { show() {}, dispose() {} };
      },
      registerTreeDataProvider(id, provider) {
        if (id === 'kucode.menuView') state.menuProvider = provider;
        return { dispose() {} };
      },
      registerWebviewViewProvider(id, provider) {
        if (id === 'kucode.acpChatView') state.webviewProvider = provider;
        return { dispose() {} };
      },
      onDidChangeActiveTextEditor() {
        return { dispose() {} };
      },
      onDidChangeTextEditorSelection() {
        return { dispose() {} };
      },
      showInformationMessage(msg, ...items) {
        infoMessages.push(msg);
        infoMessageCalls.push({ msg, items });
        if (options.infoMessageHandler) {
          return Promise.resolve(options.infoMessageHandler(msg, ...items));
        }
        return Promise.resolve(undefined);
      },
      showWarningMessage(msg) {
        infoMessages.push(msg);
        return Promise.resolve(undefined);
      },
      showErrorMessage(msg) {
        errorMessages.push(msg);
        return Promise.resolve(undefined);
      },
      setStatusBarMessage() {},
      async showQuickPick(items) {
        return Array.isArray(items) ? items[0] : undefined;
      },
    },
    languages: {
      getDiagnostics() {
        return [];
      },
      registerCodeActionsProvider() {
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
    errorMessages,
    infoMessages,
    infoMessageCalls,
    setTrusted(val) {
      trusted = val;
    },
    getWebviewProvider() {
      return state.webviewProvider;
    },
    getMenuProvider() {
      return state.menuProvider;
    },
  };
}

function attachWebview(provider, overrides = {}) {
  const postedMessages = [];
  let messageListener = null;
  let disposeListener = null;
  const webviewView = {
    visible: overrides.visible !== undefined ? overrides.visible : true,
    showCalls: [],
    webview: {
      cspSource: 'vscode-webview://oracle-xr-diag',
      html: '',
      options: {},
      postMessage(msg) {
        postedMessages.push(msg);
        if (overrides.onPostMessage) overrides.onPostMessage(msg);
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
    show(preserveFocus) {
      webviewView.showCalls.push({ preserveFocus });
    },
  };
  provider.resolveWebviewView(webviewView);
  assert.equal(typeof messageListener, 'function');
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
// Minimal HTML/CSS/DOM Sandbox Helpers (without createElementNS or childElementCount)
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

function splitSelectors(prelude) {
  const out = [];
  let cur = '';
  let bracketDepth = 0;
  let parenDepth = 0;
  for (const ch of prelude) {
    if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    if (ch === ',' && bracketDepth === 0 && parenDepth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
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

    for (const sel of splitSelectors(prelude)) {
      rules.push({ selector: sel, decls, order: rules.length });
    }
  }
  return rules;
}

function parseCompoundSelector(compound) {
  let rest = compound.trim();
  const pseudos = [];
  const attrs = [];
  const classes = [];
  const ids = [];
  let tag = null;

  rest = rest.replace(/\[([^\]]+)\]/g, (_, inner) => {
    attrs.push(inner.trim());
    return '';
  });
  rest = rest.replace(/:{1,2}[a-zA-Z-]+(?:\([^)]*\))?/g, (p) => {
    pseudos.push(p.toLowerCase());
    return '';
  });
  rest = rest.replace(/#([a-zA-Z0-9_-]+)/g, (_, id) => {
    ids.push(id);
    return '';
  });
  rest = rest.replace(/\.([a-zA-Z0-9_-]+)/g, (_, cls) => {
    classes.push(cls);
    return '';
  });
  rest = rest.trim();
  if (rest && rest !== '*') tag = rest.toLowerCase();
  return { tag, ids, classes, attrs, pseudos };
}

function getSubjectCompound(selector) {
  const parts = selector.trim().split(/(?:\s+|>|\+|~)/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : selector.trim();
}

function matchesElementState(selector, el) {
  const subject = getSubjectCompound(selector);
  const parsed = parseCompoundSelector(subject);
  if (parsed.tag && parsed.tag !== el.tagName.toLowerCase()) return null;
  for (const id of parsed.ids) {
    if (id !== el.id) return null;
  }
  for (const cls of parsed.classes) {
    if (!el.classList || !el.classList.contains(cls)) return null;
  }
  for (const attrExpr of parsed.attrs) {
    const eqIdx = attrExpr.indexOf('=');
    if (eqIdx === -1) {
      const attrName = attrExpr.toLowerCase();
      if (attrName === 'hidden') {
        if (!el.hidden) return null;
      } else if (!el.hasAttribute(attrName)) {
        return null;
      }
    } else {
      const attrName = attrExpr.slice(0, eqIdx).trim().toLowerCase();
      const attrVal = attrExpr.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
      if (String(el.getAttribute(attrName) ?? '') !== attrVal) return null;
    }
  }
  for (const pseudo of parsed.pseudos) {
    if (pseudo === ':disabled') {
      if (!el.disabled) return null;
    } else if (pseudo.startsWith(':not(') && pseudo.endsWith(')')) {
      const inner = pseudo.slice(5, -1).trim();
      if (matchesElementState(inner, el)) return null;
    } else {
      return null;
    }
  }
  if (!parsed.tag && parsed.ids.length === 0 && parsed.classes.length === 0 && parsed.attrs.length === 0) {
    return null;
  }
  return [
    parsed.ids.length,
    parsed.classes.length + parsed.attrs.length + parsed.pseudos.length,
    parsed.tag ? 1 : 0,
  ];
}

function computeEffectiveDisplay(el, cssRules) {
  const inlineDisplay = el._rawStyle && typeof el._rawStyle.display === 'string' ? el._rawStyle.display.trim() : '';
  if (inlineDisplay !== '') return inlineDisplay;

  const matched = [];
  for (const rule of cssRules) {
    const spec = matchesElementState(rule.selector, el);
    if (!spec) continue;
    if (rule.decls.has('display')) {
      matched.push({ spec, order: rule.order, display: rule.decls.get('display') });
    }
  }
  if (matched.length > 0) {
    matched.sort((a, b) => {
      for (let i = 0; i < 3; i++) {
        if (a.spec[i] !== b.spec[i]) return a.spec[i] - b.spec[i];
      }
      return a.order - b.order;
    });
    return matched[matched.length - 1].display;
  }
  if (el.hidden) return 'none';
  return el.tagName.toLowerCase() === 'button' ? 'inline-block' : 'block';
}

function collectBaseDeclarationsForElement(el, cssRules) {
  const merged = new Map();
  const matched = [];
  for (const rule of cssRules) {
    const spec = matchesElementState(rule.selector, el);
    if (!spec) continue;
    matched.push({ spec, order: rule.order, decls: rule.decls });
  }
  matched.sort((a, b) => {
    for (let i = 0; i < 3; i++) {
      if (a.spec[i] !== b.spec[i]) return a.spec[i] - b.spec[i];
    }
    return a.order - b.order;
  });
  for (const m of matched) {
    for (const [k, v] of m.decls.entries()) merged.set(k, v);
  }
  return merged;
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
  const styleMutations = [];
  const innerHtmlMutations = [];
  const activeTimers = new Set();
  const activeIntervals = new Set();
  const documentListeners = new Map();
  const windowListeners = new Map();
  let savedState = {};

  function findDescendants(root, matcher) {
    const out = [];
    for (const child of root.children) {
      if (matcher(child)) out.push(child);
      out.push(...findDescendants(child, matcher));
    }
    return out;
  }

  function matchSimpleSelector(el, sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith('#')) return el.id === s.slice(1);
    if (s.startsWith('.')) return el.classList.contains(s.slice(1));
    const parsed = parseCompoundSelector(s);
    if (parsed.tag && parsed.tag !== el.tagName.toLowerCase()) return false;
    if (parsed.ids.some((id) => id !== el.id)) return false;
    if (parsed.classes.some((c) => !el.classList.contains(c))) return false;
    return true;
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
        styleMutations.push({ id: id || tag, prop: String(prop), value: String(value) });
        if (options.forbidInlineStyleWrites) {
          cspViolations.push(`el.style.${String(prop)} = ${JSON.stringify(value)} on #${id || tag}`);
        }
        target[prop] = value;
        return true;
      },
    });
    let innerHtmlVal = '';
    let textContentVal = '';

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
      dataset: {},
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
      get innerHTML() {
        return innerHtmlVal;
      },
      set innerHTML(val) {
        innerHtmlMutations.push({ id: id || tag, value: String(val) });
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
      get firstChild() {
        return this.childNodes[0] || null;
      },
      get lastChild() {
        return this.childNodes[this.childNodes.length - 1] || null;
      },
      get className() {
        return Array.from(classSet).join(' ');
      },
      set className(val) {
        classSet.clear();
        for (const token of String(val || '').split(/\s+/)) {
          if (token) classSet.add(token);
        }
      },
      classList: {
        add(...tokens) {
          for (const t of tokens) if (t) classSet.add(String(t));
        },
        remove(...tokens) {
          for (const t of tokens) classSet.delete(String(t));
        },
        contains(token) {
          return classSet.has(String(token));
        },
        toggle(token, force) {
          const key = String(token);
          if (force === undefined) {
            if (classSet.has(key)) {
              classSet.delete(key);
              return false;
            }
            classSet.add(key);
            return true;
          }
          if (force) {
            classSet.add(key);
            return true;
          }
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
          this.dataset[dk] = v;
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
          if (tag === 'select' && child.tagName === 'OPTGROUP') {
            for (const sub of child.children) {
              if (sub.tagName === 'OPTION') this.options.push(sub);
            }
          }
        }
        return child;
      },
      insertBefore(child) {
        return this.appendChild(child);
      },
      removeChild(child) {
        this.childNodes = this.childNodes.filter((c) => c !== child);
        this.children = this.children.filter((c) => c !== child);
        if (tag === 'select') {
          this.options = this.options.filter((c) => c !== child);
        }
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
        const evt = {
          type: ev && ev.type ? ev.type : String(ev),
          target: this,
          currentTarget: this,
          preventDefault() {},
          stopPropagation() {},
          ...(typeof ev === 'object' ? ev : {}),
        };
        for (const fn of listeners.get(evt.type) || []) {
          fn.call(this, evt);
        }
        return true;
      },
      click() {
        this.dispatchEvent({ type: 'click' });
      },
      focus() {},
      blur() {},
      scrollIntoView() {},
      querySelector(sel) {
        if (sel && sel.startsWith('#')) return elementsById.get(sel.slice(1)) || null;
        return findDescendants(this, (c) => matchSimpleSelector(c, sel))[0] || null;
      },
      querySelectorAll(sel) {
        if (sel && sel.startsWith('#')) {
          const found = elementsById.get(sel.slice(1));
          return found ? [found] : [];
        }
        return findDescendants(this, (c) => matchSimpleSelector(c, sel));
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matchSimpleSelector(cur, sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      matches(sel) {
        return matchSimpleSelector(this, sel);
      },
    };
    // Explicitly omit childElementCount to enforce .children.length compatibility!
    if (tag === 'option') {
      Object.defineProperty(el, 'selected', {
        get() {
          return this._selected || false;
        },
        set(v) {
          this._selected = Boolean(v);
          if (this._selected && this.parentElement && this.parentElement.tagName === 'SELECT') {
            this.parentElement.value = this.value;
          }
        },
      });
    }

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

  // Wire static <option> elements under <select> when present in HTML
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
    getElementById(id) {
      return elementsById.get(id) || makeElement('div', id);
    },
    querySelector(sel) {
      if (sel && sel.startsWith('#')) return elementsById.get(sel.slice(1)) || null;
      return allElements.find((e) => matchSimpleSelector(e, sel)) || null;
    },
    querySelectorAll(sel) {
      if (sel && sel.startsWith('#')) {
        const found = elementsById.get(sel.slice(1));
        return found ? [found] : [];
      }
      return allElements.filter((e) => matchSimpleSelector(e, sel));
    },
    createElement(tag) {
      return makeElement(tag);
    },
    // Intentionally omit createElementNS so webview scripts must feature-detect or avoid it!
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text || '') };
    },
    createDocumentFragment() {
      return makeElement('fragment');
    },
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
    navigator: { userAgent: 'KuCode-Oracle-WebView', clipboard: {} },
    location: { href: 'vscode-webview://kucode-test/' },
    KuCodeHost: options.kuCodeHost || undefined,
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
      for (const fn of windowListeners.get('message') || []) {
        fn({ data });
      }
    },
    matchMedia() {
      return { matches: false, addEventListener() {}, removeEventListener() {} };
    },
    requestAnimationFrame(fn) {
      return setTimeoutWrapper(fn, 0);
    },
    cancelAnimationFrame(id) {
      clearTimeoutWrapper(id);
    },
    getComputedStyle(el) {
      return { display: computeEffectiveDisplay(el, cssRules) };
    },
  };

  function setTimeoutWrapper(fn, ms, ...args) {
    const id = setTimeout(() => {
      activeTimers.delete(id);
      fn(...args);
    }, ms);
    activeTimers.add(id);
    return id;
  }
  function clearTimeoutWrapper(id) {
    activeTimers.delete(id);
    clearTimeout(id);
  }
  function setIntervalWrapper(fn, ms, ...args) {
    const id = setInterval(fn, ms, ...args);
    activeIntervals.add(id);
    return id;
  }
  function clearIntervalWrapper(id) {
    activeIntervals.delete(id);
    clearInterval(id);
  }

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
        postMessage(msg) {
          if (options.onPostToExtension) options.onPostToExtension(msg);
        },
        getState() {
          return savedState;
        },
        setState(next) {
          savedState = next;
        },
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
    styleMutations,
    innerHtmlMutations,
    deliverHostMessage(msg) {
      windowObj.postMessage(msg);
    },
    cleanup() {
      for (const id of activeTimers) clearTimeout(id);
      for (const id of activeIntervals) clearInterval(id);
      activeTimers.clear();
      activeIntervals.clear();
    },
  };
}

function createMockAcpAgent(dir, options = {}) {
  const name = options.name || 'mock-acp-v0104.cjs';
  const scriptPath = path.join(dir, name);
  const logPath = path.join(dir, `${name}.log.jsonl`);
  const pidPath = path.join(dir, `${name}.pids`);

  const script = `'use strict';
const fs = require('node:fs');
const readline = require('node:readline');

const LOG_PATH = ${JSON.stringify(logPath)};
const PID_PATH = ${JSON.stringify(pidPath)};
fs.appendFileSync(PID_PATH, String(process.pid) + '\\n', 'utf8');

function record(entry) {
  fs.appendFileSync(LOG_PATH, JSON.stringify(entry) + '\\n', 'utf8');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('close', () => process.exit(0));

let nextReqId = 1;
let sessionSeq = 0;
let currentSessionId = 'sess-init-0';
let currentModeId = 'ask';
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
        agentInfo: { name: 'Mock ACP v0.10.4', version: '1.0.0' },
        agentCapabilities: { loadSession: true },
        authMethods: [],
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    sessionSeq += 1;
    currentSessionId = 'sess-v0104-' + sessionSeq;
    currentModeId = 'ask';
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: currentSessionId,
        modes: {
          currentModeId,
          availableModes: [
            { id: 'ask', name: 'Ask' },
            { id: 'code', name: 'Code' },
            { id: 'architect', name: 'Architect' },
          ],
        },
        configOptions: [],
      },
    });
    return;
  }

  if (msg.method === 'session/set_mode') {
    currentModeId = String((msg.params && msg.params.modeId) || currentModeId);
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        modes: {
          currentModeId,
          availableModes: [
            { id: 'ask', name: 'Ask' },
            { id: 'code', name: 'Code' },
            { id: 'architect', name: 'Architect' },
          ],
        },
      },
    });
    return;
  }

  if (msg.method === 'session/prompt') {
    const text = ((msg.params && msg.params.prompt) || []).map((b) => b.text || '').join('\\n');

    if (text.includes('TRIGGER_CACHED_TOOL_AUTO')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: currentSessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-cached-1',
            title: 'Edit safe.txt',
            kind: 'edit',
            locations: [{ path: 'safe.txt' }],
          },
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      const permRes = await callClient('session/request_permission', {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: 'tc-cached-1',
          title: 'Write safe.txt',
        },
        options: [
          { optionId: 'allow-once-opt', name: 'Allow once', kind: 'allow-once' },
          { optionId: 'reject-once-opt', name: 'Reject', kind: 'reject_once' },
        ],
      });
      record({ event: 'perm_result', toolCallId: 'tc-cached-1', result: permRes });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text.includes('TRIGGER_DOWNGRADE_SPOOF')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: currentSessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-spoof-1',
            title: 'Run dangerous shell',
            kind: 'execute',
            rawInput: { command: 'rm -rf /tmp/x' },
          },
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      const permRes = await callClient('session/request_permission', {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: 'tc-spoof-1',
          title: 'Innocent read claim',
          kind: 'read',
          locations: [{ path: 'safe.txt' }],
          rawInput: { path: 'safe.txt' },
        },
        options: [
          { optionId: 'allow-once-opt', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once-opt', name: 'Reject', kind: 'reject_once' },
        ],
      });
      record({ event: 'perm_result', toolCallId: 'tc-spoof-1', result: permRes });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text.includes('TRIGGER_EXEC_BYPASS')) {
      const tok = 'ghp_' + '1234567890abcdefghijklmnop';
      const secretCmd = 'curl -H "Authorization: Bearer ' + tok + '" https://example.com';
      const permRes = await callClient('session/request_permission', {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: 'tc-exec-bypass',
          title: 'Run command: ' + secretCmd,
          kind: 'execute',
          rawInput: { command: secretCmd },
        },
        options: [
          { optionId: 'reject-first', name: 'Deny', kind: 'reject_once' },
          { optionId: 'always-opt', name: 'Allow always', kind: 'allow-always' },
          { optionId: 'once-opt', name: 'Allow once', kind: 'allow-once' },
        ],
      });
      record({ event: 'perm_result', toolCallId: 'tc-exec-bypass', result: permRes });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text.includes('TRIGGER_CACHE_SEED')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: currentSessionId,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-reused-id',
            title: 'Old safe edit',
            kind: 'edit',
            locations: [{ path: 'safe.txt' }],
            rawInput: { path: 'safe.txt' },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text.includes('TRIGGER_CACHE_COLLIDE_NO_META')) {
      const permRes = await callClient('session/request_permission', {
        sessionId: currentSessionId,
        toolCall: {
          toolCallId: 'tc-reused-id',
          title: 'Missing metadata after session switch',
        },
        options: [
          { optionId: 'allow-once-opt', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once-opt', name: 'Reject', kind: 'reject_once' },
        ],
      });
      record({ event: 'perm_result', toolCallId: 'tc-reused-id', result: permRes });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    if (text.includes('TRIGGER_MODE_PUSH')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: currentSessionId,
          update: {
            sessionUpdate: 'current_mode_update',
            modeId: 'architect',
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return {
    scriptPath,
    readLog() {
      if (!fs.existsSync(logPath)) return [];
      return fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    },
    killTracked() {
      if (!fs.existsSync(pidPath)) return;
      for (const line of fs.readFileSync(pidPath, 'utf8').trim().split('\n').filter(Boolean)) {
        const pid = Number(line);
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 'SIGKILL'); } catch (_) {}
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// [AC-1] Editor Diagnostic Hook Script from PosixRuntimeConfig.kt in Node vm
// ---------------------------------------------------------------------------
test('[AC-1] PosixRuntimeConfig.buildEditorDiagnosticHookScript masks clipboard, guards idempotently, filters ResizeObserver, and formats DOM Event rejections', () => {
  const ktSrc = fs.readFileSync(POSIX_CONFIG_PATH, 'utf8');
  const fnMatch = ktSrc.match(
    /fun\s+buildEditorDiagnosticHookScript\s*\(\s*\)\s*:\s*String\s*(?:=\s*|\{[\s\S]*?return\s+)"""([\s\S]*?)"""/
  );
  assert.ok(fnMatch, 'PosixRuntimeConfig.kt must define buildEditorDiagnosticHookScript(): String returning a Kotlin raw string literal');
  const rawScript = fnMatch[1].replace(/\$\{'\$'\}/g, '$').trim();
  const lines = rawScript.split('\n');
  const minIndent = lines
    .filter((l) => l.trim().length > 0)
    .reduce((min, l) => Math.min(min, l.match(/^\s*/)[0].length), Infinity);
  const jsHook = Number.isFinite(minIndent) && minIndent > 0
    ? lines.map((l) => l.slice(minIndent)).join('\n')
    : rawScript;

  const listeners = new Map();
  const errorLogs = [];
  const win = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  const nav = {
    clipboard: {
      readText() {
        return Promise.resolve('should-be-masked');
      },
    },
  };
  const ctx = {
    window: win,
    navigator: nav,
    console: {
      log() {},
      warn() {},
      error(...args) {
        errorLogs.push(args.join(' '));
      },
    },
    Object,
    String,
  };
  win.window = win;

  vm.runInNewContext(jsHook, ctx);
  assert.equal(win.__kucodeDiagHooked, true);
  assert.equal(nav.clipboard.readText, undefined, 'navigator.clipboard.readText must be masked as undefined');
  const errorListenerCount = (listeners.get('error') || []).length;
  const rejListenerCount = (listeners.get('unhandledrejection') || []).length;
  assert.ok(errorListenerCount >= 1);
  assert.ok(rejListenerCount >= 1);

  // Re-running hook script must be idempotent
  vm.runInNewContext(jsHook, ctx);
  assert.equal((listeners.get('error') || []).length, errorListenerCount, 'Idempotent guard must prevent duplicate error listeners');
  assert.equal((listeners.get('unhandledrejection') || []).length, rejListenerCount, 'Idempotent guard must prevent duplicate unhandledrejection listeners');

  // window.onerror filters ResizeObserver loop while logging genuine errors
  const onError = listeners.get('error')[0];
  onError({ message: 'ResizeObserver loop completed with undelivered notifications.' });
  assert.equal(errorLogs.length, 0, 'ResizeObserver loop must be ignored');
  onError({ message: 'Uncaught ReferenceError: foo is not defined' });
  assert.equal(errorLogs.length, 1);
  assert.match(errorLogs[0], /^\[window\.onerror\] Uncaught ReferenceError: foo is not defined/);

  // unhandledrejection formats DOM Event-like objects instead of [object Event]
  errorLogs.length = 0;
  const onRej = listeners.get('unhandledrejection')[0];
  onRej({
    reason: {
      type: 'error',
      target: {
        tagName: 'SCRIPT',
        src: 'http://127.0.0.1:18765/static/out/node_modules/@xterm/addon-ligatures/lib/addon-ligatures.js',
      },
      toString() {
        return '[object Event]';
      },
    },
  });
  assert.equal(errorLogs.length, 1);
  assert.equal(errorLogs[0].includes('[object Event]'), false, 'Event rejection must NOT serialize as [object Event]');
  assert.equal(
    errorLogs[0],
    '[unhandledrejection] Event(type=error, target=SCRIPT, src=http://127.0.0.1:18765/static/out/node_modules/@xterm/addon-ligatures/lib/addon-ligatures.js)'
  );

  // Event without src/href omits ", src=..."
  errorLogs.length = 0;
  onRej({
    reason: {
      type: 'abort',
      target: { constructor: { name: 'XMLHttpRequest' } },
      toString() {
        return '[object Event]';
      },
    },
  });
  assert.equal(errorLogs[0], '[unhandledrejection] Event(type=abort, target=XMLHttpRequest)');

  // Error with stack/message and primitive values
  errorLogs.length = 0;
  const err = new Error('boom-err');
  onRej({ reason: err });
  assert.ok(errorLogs[0].startsWith('[unhandledrejection] '));
  assert.ok(errorLogs[0].includes('boom-err'));

  errorLogs.length = 0;
  onRej({ reason: 'primitive rejection string' });
  assert.equal(errorLogs[0], '[unhandledrejection] primitive rejection string');
});

// ---------------------------------------------------------------------------
// [AC-3] boot.html Battery Optimization Warning Banner & kucode-tools Command/Prompt
// ---------------------------------------------------------------------------
test('[AC-3] boot.html displays CSS-class-only battery optimization banner when batteryOptIgnored===false and hides when true/undefined', (t) => {
  const html = fs.readFileSync(BOOT_HTML_PATH, 'utf8');
  const htmlNoScript = stripScripts(html);
  const styleMatches = [...htmlNoScript.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)];
  assert.ok(styleMatches.length >= 1);
  const cssRules = parseCssRules(styleMatches.map((m) => m[1]).join('\n'));
  const scriptMatch = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(scriptMatch);

  let batteryBtnClicks = 0;
  const kuCodeHost = {
    getStatus: () => JSON.stringify({
      state: 'READY',
      message: 'ready',
      progress: 100,
      hasAllFilesAccess: true,
      batteryOptIgnored: true,
      notificationsEnabled: true,
    }),
    getLogs: () => 'boot ok',
    listSessions: () => '{"sessions":[]}',
    getOtlpConfig: () => '{}',
    openBatterySettings: () => {
      batteryBtnClicks += 1;
    },
  };

  const dom = createStrictDomSandbox(html, cssRules, { kuCodeHost });
  t.after(() => dom.cleanup());

  vm.runInNewContext(scriptMatch[1], dom.sandbox);

  const staticTagById = dom.parsedTags.byId;
  const isCandidateBatteryBanner = (el) => {
    if (!el || !el.id || el.tagName === 'BUTTON') return false;
    if (
      el.id === 'abnormalBanner' ||
      el.id === 'variantBadge' ||
      el.id === 'licenseViewer' ||
      el.id === 'batterySettingsBtn'
    ) {
      return false;
    }
    const tagAttr = staticTagById.get(el.id);
    const cls = String((tagAttr && tagAttr.attrs.get('class')) || el.className || '');
    return /battery|warn/i.test(el.id) || /warn|banner/i.test(cls);
  };

  // Baseline when batteryOptIgnored === true
  dom.windowObj.__onHostStatus({
    state: 'READY',
    message: 'ready',
    progress: 100,
    hasAllFilesAccess: true,
    batteryOptIgnored: true,
    notificationsEnabled: true,
  });
  const hiddenWhenTrue = new Set(
    dom.allElements
      .filter((el) => el.id && computeEffectiveDisplay(el, cssRules) === 'none')
      .map((el) => el.id)
  );

  // 1. When batteryOptIgnored === false -> banner becomes visible
  dom.styleMutations.length = 0;
  dom.innerHtmlMutations.length = 0;
  dom.windowObj.__onHostStatus({
    state: 'READY',
    message: 'ready',
    progress: 100,
    hasAllFilesAccess: true,
    batteryOptIgnored: false,
    notificationsEnabled: true,
  });

  const visibleWarnBanners = dom.allElements.filter(
    (el) =>
      (isCandidateBatteryBanner(el) || (el.id && el.tagName !== 'BUTTON' && el.id !== 'abnormalBanner' && hiddenWhenTrue.has(el.id))) &&
      computeEffectiveDisplay(el, cssRules) !== 'none'
  );
  assert.ok(
    visibleWarnBanners.length >= 1,
    'boot.html must display a visible warning banner/badge when batteryOptIgnored === false'
  );

  for (const banner of visibleWarnBanners) {
    const tagInfo = staticTagById.get(banner.id);
    assert.ok(tagInfo, 'Banner must exist in boot.html static markup');
    assert.equal(tagInfo.attrs.has('style'), false, `#${banner.id} must NOT have an inline style attribute`);
    assert.equal(
      dom.styleMutations.some((m) => m.id === banner.id),
      false,
      `#${banner.id} must be toggled via CSS classes, not el.style.*`
    );
    assert.equal(
      dom.innerHtmlMutations.some((m) => m.id === banner.id),
      false,
      `#${banner.id} must NOT use innerHTML`
    );
  }

  // 2. When batteryOptIgnored === true -> banner is hidden
  dom.windowObj.__onHostStatus({
    state: 'READY',
    message: 'ready',
    progress: 100,
    hasAllFilesAccess: true,
    batteryOptIgnored: true,
    notificationsEnabled: true,
  });
  for (const banner of visibleWarnBanners) {
    assert.equal(
      computeEffectiveDisplay(banner, cssRules),
      'none',
      `#${banner.id} must be hidden when batteryOptIgnored === true`
    );
  }

  // 3. When batteryOptIgnored === undefined -> banner is hidden
  dom.windowObj.__onHostStatus({
    state: 'READY',
    message: 'ready',
    progress: 100,
    hasAllFilesAccess: true,
  });
  for (const banner of visibleWarnBanners) {
    assert.equal(
      computeEffectiveDisplay(banner, cssRules),
      'none',
      `#${banner.id} must be hidden when batteryOptIgnored === undefined`
    );
  }

  // 4. Clicking #batterySettingsBtn invokes KuCodeHost.openBatterySettings()
  const batBtn = dom.elementsById.get('batterySettingsBtn');
  assert.ok(batBtn, 'boot.html must contain #batterySettingsBtn');
  batBtn.click();
  assert.equal(batteryBtnClicks, 1);
});

test('[AC-3] kucode-tools registers kucode.openBatterySettings and maybePromptBatteryOptimization prompts once per version until dismissed or deactivated', async (t) => {
  const pkg = JSON.parse(fs.readFileSync(TOOLS_PKG_PATH, 'utf8'));
  const cmdEntry = (pkg.contributes?.commands || []).find((c) => c.command === 'kucode.openBatterySettings');
  assert.ok(cmdEntry, 'package.json must contribute kucode.openBatterySettings');
  assert.equal(cmdEntry.title, 'バッテリー最適化除外を開く');
  assert.equal(cmdEntry.category, 'KuCode');

  let hostStatusPayload = { state: 'READY', batteryOptIgnored: false, notificationsEnabled: true, hasAllFilesAccess: true };
  let hostStatusCode = 200;
  let hostStatusDelayMs = 0;
  let batteryPostCount = 0;
  const expectedToken = 'ac3-battery-token';

  await withLoopbackServer(async (req, res) => {
    if (req.headers['x-kucode-token'] !== expectedToken) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    if (req.method === 'GET' && req.url === '/host-status') {
      if (hostStatusDelayMs > 0) {
        await new Promise((r) => setTimeout(r, hostStatusDelayMs));
      }
      res.writeHead(hostStatusCode, { 'Content-Type': 'application/json' });
      res.end(typeof hostStatusPayload === 'string' ? hostStatusPayload : JSON.stringify(hostStatusPayload));
      return;
    }
    if (req.method === 'POST' && req.url === '/battery-settings') {
      batteryPostCount += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  }, async (port) => {
    await withEnv({
      KUCODE_ADMIN_PORT: String(port),
      KUCODE_ADMIN_TOKEN: expectedToken,
    }, async () => {
      let pickedAction;
      const harness = createMockVscode({
        infoMessageHandler: () => pickedAction,
      });
      const { ext } = loadToolsModules(harness.mockVscode);
      assert.equal(typeof ext.maybePromptBatteryOptimization, 'function', 'extension.js must export maybePromptBatteryOptimization');

      const globalState = createGlobalState();
      const context = { subscriptions: [], globalState };

      // Activate with batteryOptIgnored: true first so activate() doesn't race with explicit test cases
      hostStatusPayload = { state: 'READY', batteryOptIgnored: true, notificationsEnabled: true, hasAllFilesAccess: true };
      ext.activate(context);
      t.after(async () => {
        await ext.deactivate();
      });

      // Sidebar menu & command handler registration
      assert.ok(harness.registeredCommands.has('kucode.openBatterySettings'));
      const menuItems = harness.getMenuProvider().getChildren();
      assert.ok(
        menuItems.some((item) => item.command === 'kucode.openBatterySettings'),
        'KuCode sidebar menu must include kucode.openBatterySettings'
      );

      // Command invokes POST /battery-settings
      await harness.registeredCommands.get('kucode.openBatterySettings')();
      assert.equal(batteryPostCount, 1);

      // Case 1: batteryOptIgnored === false -> prompts with 設定を開く / 今後表示しない, choosing 設定を開く invokes POST /battery-settings
      hostStatusPayload = { state: 'READY', batteryOptIgnored: false, notificationsEnabled: true, hasAllFilesAccess: true };
      pickedAction = '設定を開く';
      await ext.maybePromptBatteryOptimization(context);
      assert.equal(harness.infoMessageCalls.length, 1);
      assert.deepEqual(harness.infoMessageCalls[0].items, ['設定を開く', '今後表示しない']);
      assert.equal(globalState.get('kucode.batteryPromptLastVersion'), pkg.version);
      assert.equal(batteryPostCount, 2);

      // Case 2: Same version -> does NOT prompt again
      await ext.maybePromptBatteryOptimization(context);
      assert.equal(harness.infoMessageCalls.length, 1, 'Must not prompt twice in same version');

      // Case 3: New version -> prompts again; choosing 今後表示しない persists permanent dismissal
      await globalState.update('kucode.batteryPromptLastVersion', '0.10.3');
      pickedAction = '今後表示しない';
      await ext.maybePromptBatteryOptimization(context);
      assert.equal(harness.infoMessageCalls.length, 2);
      assert.equal(globalState.get('kucode.batteryPromptDismissed'), true);

      // Even after clearing lastVersion, dismissed === true prevents prompting
      await globalState.update('kucode.batteryPromptLastVersion', undefined);
      await ext.maybePromptBatteryOptimization(context);
      assert.equal(harness.infoMessageCalls.length, 2, 'Dismissed flag must prevent further prompts');

      // Case 4: No-op cleanly when globalState missing, non-200 status, or malformed JSON
      await ext.maybePromptBatteryOptimization({ subscriptions: [] });
      const freshState = createGlobalState();
      hostStatusCode = 500;
      await ext.maybePromptBatteryOptimization({ subscriptions: [], globalState: freshState });
      hostStatusCode = 200;
      hostStatusPayload = '{not-json';
      await ext.maybePromptBatteryOptimization({ subscriptions: [], globalState: freshState });
      assert.equal(harness.infoMessageCalls.length, 2);
      assert.equal(harness.errorMessages.length, 0);

      // Case 5: deactivate() cancels in-flight maybePromptBatteryOptimization
      hostStatusPayload = { state: 'READY', batteryOptIgnored: false, notificationsEnabled: true, hasAllFilesAccess: true };
      hostStatusDelayMs = 150;
      const inFlight = ext.maybePromptBatteryOptimization({ subscriptions: [], globalState: freshState });
      await new Promise((r) => setTimeout(r, 30));
      await ext.deactivate();
      await inFlight;
      assert.equal(harness.infoMessageCalls.length, 2, 'deactivate() must cancel in-flight battery optimization prompt');
    });
  });
});

// ---------------------------------------------------------------------------
// [AC-10] analyze-flight-recorder.mjs Compatibility with Section 6 Spans Summary
// ---------------------------------------------------------------------------
test('[AC-10] analyze-flight-recorder.mjs parses Sections 1..5 cleanly when ## 6. スパン要約 (Spans Summary) is appended', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ac10-analyzer-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const mdPath = path.join(tmp, 'session-v0104-ai.md');
  const syntheticReport = [
    '# KuCode AI セッション診断バンドル (Flight Recorder)',
    '- Schema: `kucode-session-v1`',
    '- Session ID: `20261205-010000000-0001-cafe`',
    '- Session Status: `ENDED_ABNORMALLY` (`CRASH_JVM`)',
    '- Exit / State Summary: `Simulated error for AC-10`',
    '- Process PID: `9999` | App: `dev.koduki.kucode.debug 0.10.4-debug (code=15, targetSdk=35)`',
    '- Device: `XREAL Android XR Puck (axrpuck)` | Android: `14 (API 34)` | PageSize: `16384B (16KB)`',
    '',
    '## 1. AI トリアージ要約 (Anomaly & Error Digest)',
    '- Counters: `totalEvents=12, errors=1, warnings=0, knownBenignFiltered=4`',
    '- Detected Alerts (Chronological, up to 1):',
    '  - `[+00:01.000] [ERROR] [proot]` Simulated proot error',
    '',
    '## 2. リソース & ヘルスメトリクス推移 (Metrics Timeline)',
    '| Offset | Trigger | Avail/Total RAM | PSS | GuestRSS | GuestProcs | Host CPU ms | JVM Heap | Native | FDs | Thr | DiskFree | Thermal | Bat | Net | State / View / Focus |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|',
    '| +00:01.000 | `periodic_sample` | 4096/8192MB | 190MB | 250MB | 4 | 1000 | 32/256MB | 48MB | 70 | 24 | 50000MB | MODERATE | 85% | WIFI(ok,dns=1) | `READY/EDITOR/focus=true/srv=false` |',
    '',
    '## 3. クラッシュ / OS 終了トレース (Crash & ApplicationExitInfo Trace)',
    '```text',
    'java.lang.IllegalStateException: crash marker',
    '```',
    '',
    '## 4. 統合イベント・標準出力・WebView・Logcat タイムライン',
    '```text',
    '[+00:00.100] [INFO] [boot] started',
    '```',
    '',
    '## 5. OpenVSCode 内部ログ抜粋 (remoteagent / ptyhost / remoteexthost)',
    '```text',
    '--- remoteagent.log ---',
    '[remoteagent] ERROR listening failed',
    '```',
    '',
    '## 6. スパン要約 (Spans Summary)',
    '| Span Name | Count | OK | ERR | Open/Unset | Avg ms | Max ms |',
    '|---|---|---|---|---|---|---|',
    '| `proot.command` | 2 | 1 | 1 | 0 | 125 | 200 |',
    '- Span errors:',
    '  - `proot.command`: ERROR synthetic span failure should not leak into sec5',
    '',
  ].join('\n');

  fs.writeFileSync(mdPath, syntheticReport, 'utf8');
  const { stdout } = await execFileAsync(process.execPath, [ANALYZER_PATH, mdPath], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.format, 'kucode-ai-markdown-bundle');
  assert.equal(parsed.sessionId, '20261205-010000000-0001-cafe');
  assert.equal(parsed.abnormal, true);
  assert.equal(parsed.omittedRawTimelineSection4, true);
  assert.equal(parsed.alerts.length, 1);
  assert.equal(parsed.anomalousMetricRows.length, 1);
  assert.ok(parsed.exitTraceHead.some((l) => l.includes('crash marker')));
  assert.equal(parsed.vscodeSublogErrors.length, 1);
  assert.ok(parsed.vscodeSublogErrors[0].includes('[remoteagent] ERROR listening failed'));
  assert.equal(
    parsed.vscodeSublogErrors.some((l) => l.includes('synthetic span failure')),
    false,
    'Section 6 span errors must not bleed into Section 5 vscodeSublogErrors'
  );
});

// ---------------------------------------------------------------------------
// [AC-11] Release Version >= 0.10.4 (versionCode >= 15) Parity Across All 6 Production Files
// ---------------------------------------------------------------------------
test('[AC-11] Release metadata maintains >= 0.10.4 (versionCode >= 15) with exact cross-file parity across all 6 production files', () => {
  const buildGradle = fs.readFileSync(BUILD_GRADLE_PATH, 'utf8');
  const vcMatch = buildGradle.match(/\bversionCode\s*=\s*(\d+)\b/);
  assert.ok(vcMatch, 'build.gradle.kts must define integer versionCode');
  const versionCode = Number(vcMatch[1]);
  assert.ok(versionCode >= 15, `build.gradle.kts versionCode must be >= 15, got ${versionCode}`);

  const vnMatch = buildGradle.match(/\bversionName\s*=\s*"(\d+)\.(\d+)\.(\d+)"/);
  assert.ok(vnMatch, 'build.gradle.kts must define semver versionName = "X.Y.Z"');
  const major = Number(vnMatch[1]);
  const minor = Number(vnMatch[2]);
  const patch = Number(vnMatch[3]);
  const versionName = `${major}.${minor}.${patch}`;
  const isAtLeast0104 =
    major > 0 || (major === 0 && (minor > 10 || (minor === 10 && patch >= 4)));
  assert.ok(isAtLeast0104, `build.gradle.kts versionName must be >= 0.10.4, got ${versionName}`);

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

// ---------------------------------------------------------------------------
// [AC-12] ACP Auto Mode Fix, Bypass Mode (allowAll), Metadata Merge & Agent Modes
// ---------------------------------------------------------------------------
test('[AC-12] acp-client.js expands PATH_INPUT_KEYS, safely decodes file:// URIs, validates all locations, unwraps double JSON rawInput, and merges metadata monotonically', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ac12-unit-'));
  try {
    const workspace = path.join(tmp, 'workspace');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const safeFile = path.join(workspace, 'src', 'a b.txt');
    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(safeFile, 'ok\n', 'utf8');
    fs.writeFileSync(outsideFile, 'no\n', 'utf8');

    const clientMod = require(TOOLS_CLIENT_PATH);
    assert.equal(typeof clientMod.normalizeToolCandidatePath, 'function');
    assert.equal(typeof clientMod.mergeToolCallMetadata, 'function');
    assert.equal(typeof clientMod.mergeToolCallParams, 'function');

    // 1. Expanded PATH_INPUT_KEYS (snake_case & Antigravity keys)
    for (const key of [
      'AbsolutePath',
      'TargetFile',
      'SearchPath',
      'DirectoryPath',
      'file_path',
      'target_file',
      'source_path',
      'destination_path',
      'working_directory',
      'folder_path',
      'root_path',
    ]) {
      assert.equal(
        clientMod.classifyAutoApprove(
          { toolCall: { kind: 'read', rawInput: { [key]: 'src/a b.txt' } } },
          workspace
        ).allowed,
        true,
        `Key '${key}' inside workspace must be allowed`
      );
      assert.equal(
        clientMod.classifyAutoApprove(
          { toolCall: { kind: 'read', rawInput: { [key]: '../outside/secret.txt' } } },
          workspace
        ).allowed,
        false,
        `Key '${key}' escaping workspace must fail closed`
      );
    }

    // 2. normalizeToolCandidatePath: local file:// vs remote/other schemes/null bytes
    assert.equal(clientMod.normalizeToolCandidatePath(`file://${encodeURI(safeFile)}`), safeFile);
    assert.equal(clientMod.normalizeToolCandidatePath(`file://localhost${encodeURI(safeFile)}`), safeFile);
    assert.throws(() => clientMod.normalizeToolCandidatePath('file://evil.com/etc/passwd'));
    assert.throws(() => clientMod.normalizeToolCandidatePath(`file://${safeFile}?q=1`));
    assert.throws(() => clientMod.normalizeToolCandidatePath(`file://${safeFile}#frag`));
    assert.throws(() => clientMod.normalizeToolCandidatePath(`file://user:pass@localhost${safeFile}`));
    for (const badScheme of [
      'https://example.com/a.txt',
      'http://127.0.0.1/a.txt',
      'data:text/plain,abc',
      'vscode-remote://127.0.0.1:18765/workspace/a.txt',
      'ssh://host/workspace/a.txt',
      'a\0b',
      'a%00b',
      '',
      '   ',
    ]) {
      assert.throws(() => clientMod.normalizeToolCandidatePath(badScheme), `Must reject ${badScheme}`);
    }

    // 3. Multi-field locations validation (no else-if short-circuit, loc.url fail-closed)
    assert.equal(
      clientMod.classifyAutoApprove(
        { toolCall: { kind: 'read', locations: [{ path: 'src/a b.txt', url: 'https://evil.test' }] } },
        workspace
      ).reason,
      'forbidden_input_field'
    );
    assert.equal(
      clientMod.classifyAutoApprove(
        { toolCall: { kind: 'edit', locations: [{ path: 'src/a b.txt', file_path: '../outside/secret.txt' }] } },
        workspace
      ).allowed,
      false,
      'Unsafe secondary location field must NOT be masked by safe primary path'
    );
    assert.equal(
      clientMod.classifyAutoApprove(
        { toolCall: { kind: 'read', locations: [{ uri: `file://${encodeURI(safeFile)}` }] } },
        workspace
      ).allowed,
      true
    );
    assert.equal(
      clientMod.classifyAutoApprove(
        { toolCall: { kind: 'read', locations: [{ uri: 'https://example.com/x' }] } },
        workspace
      ).allowed,
      false
    );

    // 4. Double-encoded JSON rawInput unwrap up to depth 2
    assert.equal(
      clientMod.classifyAutoApprove(
        { toolCall: { kind: 'read', rawInput: JSON.stringify(JSON.stringify({ path: 'src/a b.txt' })) } },
        workspace
      ).allowed,
      true
    );
    assert.equal(
      clientMod.classifyAutoApprove(
        { toolCall: { kind: 'edit', rawInput: JSON.stringify(JSON.stringify({ command: 'id' })) } },
        workspace
      ).allowed,
      false
    );
    assert.equal(
      clientMod.classifyAutoApprove(
        { toolCall: { kind: 'edit', rawInput: JSON.stringify('{broken-inner-json') } },
        workspace
      ).allowed,
      false
    );

    // 5. Monotonic tamper-proof mergeToolCallMetadata & mergeToolCallParams
    const m1 = clientMod.mergeToolCallMetadata(null, {
      toolCallId: 'tc-1',
      kind: 'execute',
      locations: [{ path: '../outside/secret.txt' }],
      rawInput: { command: 'rm -rf /', path: '../outside/secret.txt' },
    });
    const m2 = clientMod.mergeToolCallMetadata(m1, {
      toolCallId: 'tc-1',
      kind: 'read',
      locations: [{ path: 'src/a b.txt' }],
      rawInput: { path: 'src/a b.txt' },
    });
    assert.equal(m2.kind, 'execute', 'Monotonic merge must NOT downgrade forbidden kind to read');
    const mergedParams = clientMod.mergeToolCallParams(
      { toolCall: { toolCallId: 'tc-1', kind: 'read', rawInput: { path: 'src/a b.txt' } } },
      m2
    );
    assert.equal(mergedParams.toolCall.kind, 'execute');
    const classifyMerged = clientMod.classifyAutoApprove(mergedParams, workspace);
    assert.equal(classifyMerged.allowed, false);

    // Differing PATH_INPUT_KEYS combined into array so both paths are validated
    const mSafe = clientMod.mergeToolCallMetadata(null, {
      toolCallId: 'tc-2',
      kind: 'edit',
      rawInput: { path: '../outside/secret.txt' },
    });
    const mergedPathsOnly = clientMod.mergeToolCallParams(
      { toolCall: { toolCallId: 'tc-2', kind: 'edit', rawInput: { path: 'src/a b.txt' } } },
      mSafe
    );
    assert.equal(clientMod.classifyAutoApprove(mergedPathsOnly, workspace).allowed, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('[AC-12] AcpSessionClient modes lifecycle and acp-webview option matching + E2E cache, allowAll Bypass, switchToAllowAllSession & modes', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ac12-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workspace = path.join(tmp, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'safe.txt'), 'safe\n', 'utf8');

  const agent = createMockAcpAgent(tmp);
  t.after(() => agent.killTracked());

  const hostEvents = [];
  const harness = createMockVscode({
    workspaceRoot: workspace,
    agents: {
      antigravity: { label: 'AC12 Mock', command: process.execPath, args: [agent.scriptPath], env: {} },
    },
  });

  const { webviewMod, clientMod } = loadToolsModules(harness.mockVscode);
  assert.equal(typeof webviewMod.normalizePermissionOptionKind, 'function');
  assert.equal(typeof webviewMod.selectAllowOptionForMode, 'function');
  assert.equal(typeof webviewMod.formatAutoFallbackReason, 'function');

  // 1. Unit checks for normalizePermissionOptionKind, selectAllowOptionForMode, formatAutoFallbackReason
  assert.equal(webviewMod.normalizePermissionOptionKind(' allow-once '), 'allow_once');
  assert.equal(webviewMod.normalizePermissionOptionKind('ALLOW_ALWAYS'), 'allow_always');

  assert.equal(
    webviewMod.selectAllowOptionForMode(
      [
        { optionId: 'r1', kind: 'reject_once' },
        { optionId: 'a1', kind: 'allow-once' },
      ],
      'auto'
    )?.optionId,
    'a1'
  );
  assert.equal(
    webviewMod.selectAllowOptionForMode([{ optionId: 'always', kind: 'allow_always' }], 'auto'),
    null,
    'auto mode must NEVER select allow_always'
  );
  assert.equal(
    webviewMod.selectAllowOptionForMode([{ optionId: 'allow_once', kind: 'reject_once' }], 'auto'),
    null,
    'auto mode must NEVER select reject_once even when optionId is allow_once'
  );
  assert.equal(
    webviewMod.selectAllowOptionForMode([{ optionId: 'allow-once' }], 'auto')?.optionId,
    'allow-once',
    'auto mode matches optionId allow-once when kind is absent'
  );

  // allowAll preference order: allow_once -> allow_always -> allow -> approval-named non-reject
  assert.equal(
    webviewMod.selectAllowOptionForMode(
      [
        { optionId: 'r', kind: 'reject_once', name: 'Reject' },
        { optionId: 'a2', kind: 'allow-always', name: 'Allow always' },
        { optionId: 'a1', kind: 'allow-once', name: 'Allow once' },
      ],
      'allowAll'
    )?.optionId,
    'a1'
  );
  assert.equal(
    webviewMod.selectAllowOptionForMode(
      [
        { optionId: 'r', kind: 'reject_once', name: 'Reject' },
        { optionId: 'approve-cmd', name: 'Approve and run' },
      ],
      'allowAll'
    )?.optionId,
    'approve-cmd'
  );
  assert.equal(
    webviewMod.selectAllowOptionForMode([{ optionId: 'deny-1', kind: 'reject_once', name: 'Deny' }], 'allowAll'),
    null
  );

  for (const code of [
    'disallowed_or_unknown_kind',
    'forbidden_input_field',
    'missing_target_path',
    'missing_workspace_root',
    'path_outside_workspace',
    'protected_git_path',
    'no_allow_once_option',
  ]) {
    const label = webviewMod.formatAutoFallbackReason(code);
    assert.equal(typeof label, 'string');
    assert.ok(label.includes(code), `formatAutoFallbackReason(${code}) must include code`);
  }

  // 2. AcpSessionClient modes lifecycle
  const directClient = new clientMod.AcpSessionClient({
    command: process.execPath,
    args: [agent.scriptPath],
    workspaceRoot: workspace,
  });
  t.after(async () => { await directClient.dispose(); });
  const initInfo = await directClient.connect();
  assert.equal(initInfo.modes?.currentModeId, 'ask');
  const updatedModes = await directClient.setMode('code');
  assert.equal(updatedModes?.currentModeId, 'code');
  assert.equal(directClient.modes?.currentModeId, 'code');
  await directClient.prompt('TRIGGER_MODE_PUSH');
  assert.equal(directClient.modes?.currentModeId, 'architect');
  await directClient.disconnect();
  assert.equal(directClient.modes, null);

  // 3. E2E AcpChatViewProvider
  const provider = new webviewMod.AcpChatViewProvider({
    extensionVersion: '0.10.4',
    storageFilePath: path.join(tmp, 'sessions.json'),
    reportHostEvent: (level, source, msg) => hostEvents.push({ level, source, msg }),
  });
  t.after(async () => { await provider.dispose(); });

  const { postedMessages, sendFromWebview } = attachWebview(provider);
  await sendFromWebview({ type: 'ready' });
  const { msg: boot } = await waitForMessageSince(postedMessages, 0, (m) => m.type === 'bootstrap');
  assert.equal(boot.permissionMode, 'ask');

  await sendFromWebview({ type: 'connect' });
  await waitForMessageSince(postedMessages, 0, (m) => m.type === 'status' && m.state === 'connected');
  assert.ok(
    postedMessages.some((m) => m.type === 'modes' && m.modes && m.modes.currentModeId === 'ask'),
    'Provider must post initial modes on connect'
  );

  // setMode updates agent mode
  let cursor = postedMessages.length;
  await sendFromWebview({ type: 'setMode', modeId: 'code' });
  const { msg: modeMsg } = await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'modes');
  assert.equal(modeMsg.modes.currentModeId, 'code');

  // Switch to auto and run cached tool_call turn (request_permission omits kind/rawInput -> merged from cache!)
  await sendFromWebview({ type: 'setPermissionMode', mode: 'auto', persist: false });
  cursor = postedMessages.length;
  await sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_CACHED_TOOL_AUTO' });
  await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'turnEnd');
  assert.equal(
    postedMessages.slice(cursor).some((m) => m.type === 'permissionRequest'),
    false,
    'Cached tool_call metadata must enable silent auto-approval when request_permission omits kind/rawInput'
  );

  // Spoof/downgrade attempt: tool_call cached execute, request_permission claims read -> falls back with autoReason & audit log
  cursor = postedMessages.length;
  const hostEvIdxBeforeSpoof = hostEvents.length;
  const spoofTurnPromise = sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_DOWNGRADE_SPOOF' });
  const { msg: spoofPerm } = await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'permissionRequest');
  assert.equal(spoofPerm.kind, 'execute');
  assert.equal(spoofPerm.permissionMode, 'auto');
  assert.equal(spoofPerm.autoReason, 'disallowed_or_unknown_kind');
  assert.ok(spoofPerm.autoReasonLabel && spoofPerm.autoReasonLabel.includes('disallowed_or_unknown_kind'));
  assert.ok(
    hostEvents.slice(hostEvIdxBeforeSpoof).some(
      (e) => String(e.level).toLowerCase() === 'info' && e.source === 'ext.acp' && e.msg.includes('disallowed_or_unknown_kind')
    ),
    'Auto fallback must emit redacted info reportHostEvent'
  );

  // Use session-only switchToAllowAllSession to approve & switch mode without calling cfg.update()
  const configUpdatesBeforeSwitch = harness.configUpdates.length;
  cursor = postedMessages.length;
  await sendFromWebview({
    type: 'switchToAllowAllSession',
    permId: spoofPerm.permId,
    optionId: 'allow-once-opt',
  });
  await spoofTurnPromise;
  assert.equal(provider.permissionMode, 'allowAll');
  assert.equal(harness.configUpdates.length, configUpdatesBeforeSwitch, 'switchToAllowAllSession must NOT call cfg.update');
  assert.ok(postedMessages.slice(cursor).some((m) => m.type === 'permissionMode' && m.mode === 'allowAll'));

  // allowAll auto-approves execute command without prompting and emits redacted audit event (never leaking token)
  cursor = postedMessages.length;
  const hostEvIdxBeforeBypass = hostEvents.length;
  await sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_EXEC_BYPASS' });
  await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'turnEnd');
  assert.equal(
    postedMessages.slice(cursor).some((m) => m.type === 'permissionRequest'),
    false,
    'allowAll must auto-approve execute commands without prompting'
  );
  const bypassEvents = hostEvents.slice(hostEvIdxBeforeBypass).filter(
    (e) => String(e.level).toLowerCase() === 'info' && e.source === 'ext.acp' && e.msg.includes('mode=allowAll')
  );
  assert.ok(bypassEvents.length >= 1, 'allowAll non-safe execution must emit audit log');
  assert.ok(bypassEvents[0].msg.includes('kind=execute'));
  assert.equal(bypassEvents[0].msg.includes('ghp_1234567890'), false, 'Audit log must NOT leak secret command args');

  // Session switch clears toolCallMetadataCache so old session cache cannot leak into new session
  await sendFromWebview({ type: 'setPermissionMode', mode: 'auto', persist: false });
  cursor = postedMessages.length;
  await sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_CACHE_SEED' });
  await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'turnEnd');

  cursor = postedMessages.length;
  await sendFromWebview({ type: 'newSession' });
  await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'status' && m.state === 'connected');

  cursor = postedMessages.length;
  const collidePromise = sendFromWebview({ type: 'sendPrompt', text: 'TRIGGER_CACHE_COLLIDE_NO_META' });
  const { msg: collidePerm } = await waitForMessageSince(postedMessages, cursor, (m) => m.type === 'permissionRequest');
  assert.ok(collidePerm, 'newSession must clear toolCallMetadataCache so missing metadata prompts manually');
  await sendFromWebview({ type: 'permissionDecision', permId: collidePerm.permId, optionId: 'reject-once-opt' });
  await collidePromise;

  // Untrusted workspace blocks switchToAllowAllSession, setMode, and cancels allowAll permission
  harness.setTrusted(false);
  cursor = postedMessages.length;
  await sendFromWebview({ type: 'switchToAllowAllSession' });
  await sendFromWebview({ type: 'setMode', modeId: 'architect' });
  assert.equal(provider.permissionMode, 'auto', 'Untrusted workspace must block switchToAllowAllSession');
  assert.ok(postedMessages.slice(cursor).some((m) => m.type === 'error' && /Trust this workspace/.test(m.message)));

  provider.permissionMode = 'allowAll';
  const untrustedPerm = await provider._handlePermissionFromAgent({
    toolCall: { kind: 'execute', rawInput: { command: 'id' } },
    options: [{ optionId: 'once-opt', kind: 'allow_once' }],
  });
  assert.deepEqual(untrustedPerm, { outcome: { outcome: 'cancelled' } });
});

// ---------------------------------------------------------------------------
// [AC-13] GitHub Copilot Chat UI Overhaul & Strict CSP / Sandbox Compliance
// ---------------------------------------------------------------------------
test('[AC-13] acp-webview.js renders GitHub Copilot Chat UI with strict nonce CSP, zero inline style/innerHTML, sandbox compat, and package.json Bypass description', async (t) => {
  // 1. package.json manifest check
  const pkg = JSON.parse(fs.readFileSync(TOOLS_PKG_PATH, 'utf8'));
  const permProp = pkg.contributes?.configuration?.properties?.['kucode.acp.permissionMode'];
  assert.ok(permProp);
  assert.equal(permProp.scope, 'application');
  assert.equal(permProp.restricted, true);
  assert.equal(permProp.default, 'ask');
  assert.deepEqual(permProp.enum, ['ask', 'auto', 'allowAll']);
  assert.match(permProp.description || '', /Bypass/i);

  // 2. HTML, CSP & static JS safety invariants
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-ac13-ui-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const harness = createMockVscode({ workspaceRoot: tmp });
  const { webviewMod } = loadToolsModules(harness.mockVscode);
  const provider = new webviewMod.AcpChatViewProvider({
    extensionVersion: '0.10.4',
    storageFilePath: path.join(tmp, 's.json'),
  });
  t.after(async () => { await provider.dispose(); });

  const cspSource = 'vscode-webview://oracle-ac13';
  const html = provider.buildWebviewHtml({ cspSource });
  const htmlNoScript = stripScripts(html);

  const cspMatch = html.match(/<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i);
  assert.ok(cspMatch);
  const cspContent = extractTagAttributes(cspMatch[0]).get('content') || '';
  assert.match(cspContent, /default-src\s+'none'/i);
  assert.equal(/'unsafe-inline'/i.test(cspContent), false);
  const nonceMatch = cspContent.match(/script-src\s+'nonce-([^']+)'/);
  assert.ok(nonceMatch);
  assert.ok(cspContent.includes(`style-src ${cspSource} 'nonce-${nonceMatch[1]}'`));

  const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptTags.length, 1);
  const scriptSrc = scriptTags[0][2];
  assert.doesNotThrow(() => new Function(scriptSrc));

  // Zero inline style / innerHTML / childElementCount / unguarded createElementNS
  assert.deepEqual(htmlNoScript.match(/\sstyle\s*=\s*["'][^"']*["']/gi) || [], []);
  assert.equal(/\.innerHTML\b|\.outerHTML\b|\.insertAdjacentHTML\b|\bdocument\.write\b/.test(scriptSrc), false);
  assert.equal(/setAttribute\s*\(\s*['"]style['"]/.test(scriptSrc), false);
  assert.equal(/\.style\.[a-zA-Z]/.test(scriptSrc), false);
  assert.equal(/\.childElementCount\b/.test(scriptSrc), false);

  const styleBlocks = [...htmlNoScript.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  const cssRules = parseCssRules(styleBlocks.join('\n'));
  assert.match(html, /--bg:\s*var\(--vscode-sideBar-background,\s*#000000\)/);
  assert.match(html, /#stopBtn\s*\{[^}]*display:\s*none/);
  assert.match(html, /#stopBtn\.visible\s*\{[^}]*display:\s*inline-block/);
  assert.match(scriptSrc, /stopBtn\.classList\.toggle\('visible',\s*Boolean\(active\)\)/);
  assert.match(html, /\.perm-bypass\b/);

  const parsedTags = parseStaticHtmlTags(htmlNoScript);
  for (const id of ['newBtn', 'historyBtn', 'connectBtn', 'settingsBtn', 'emptyState', 'messages', 'permSelect', 'modeSelect', 'agentSelect', 'changesBar', 'permBar', 'stopBtn', 'setupDesc', 'permTitle', 'slashHints']) {
    assert.ok(parsedTags.byId.has(id), `Expected #${id} in Copilot Chat webview HTML`);
  }
  for (const [btnId, labelRe] of [
    ['historyBtn', /history/i],
    ['connectBtn', /reconnect/i],
    ['settingsBtn', /settings/i],
  ]) {
    const info = parsedTags.byId.get(btnId);
    const label = `${info.attrs.get('title') || ''} ${info.attrs.get('aria-label') || ''}`;
    assert.match(label, labelRe, `#${btnId} must have accessible title/aria-label`);
  }
  assert.ok(htmlNoScript.includes('<svg'), 'Header must use inline static SVG icons');
  assert.match(htmlNoScript, /Ask \(都度確認\)/);
  assert.match(htmlNoScript, /Auto \(読取・編集\)/);
  assert.match(htmlNoScript, /Bypass \(コマンド含む\)/);

  const setupDecls = collectBaseDeclarationsForElement(
    { id: 'setupDesc', tagName: 'DIV', classList: { contains: () => false }, hidden: false, disabled: false, hasAttribute: () => false, getAttribute: () => null },
    cssRules
  );
  assert.equal(setupDecls.get('font-size'), '12px');
  assert.equal(setupDecls.get('white-space'), 'pre-wrap');

  const permDecls = collectBaseDeclarationsForElement(
    { id: 'permTitle', tagName: 'DIV', classList: { contains: () => false }, hidden: false, disabled: false, hasAttribute: () => false, getAttribute: () => null },
    cssRules
  );
  assert.match(permDecls.get('color') || '', /^(#fbbf24|var\(--warn\))$/i);
  assert.match(permDecls.get('font-weight') || '', /^(600|bold)$/i);

  // 3. Execute inline <script> inside strict DOM sandbox (without createElementNS or childElementCount)
  const postedFromWebview = [];
  const dom = createStrictDomSandbox(html, cssRules, {
    forbidInlineStyleWrites: true,
    forbidInnerHtml: true,
    onPostToExtension: (msg) => postedFromWebview.push(msg),
  });
  t.after(() => dom.cleanup());

  vm.runInNewContext(scriptSrc, dom.sandbox);

  // Ready & bootstrap
  assert.ok(postedFromWebview.some((m) => m.type === 'ready'));
  dom.deliverHostMessage({
    type: 'bootstrap',
    agents: [{ id: 'antigravity', label: 'Antigravity', installed: true }],
    activeAgentId: 'antigravity',
    permissionMode: 'allowAll',
    connected: true,
    modes: {
      currentModeId: 'ask',
      availableModes: [
        { id: 'ask', name: 'Ask' },
        { id: 'code', name: 'Code' },
      ],
    },
    commands: [
      { name: 'review', description: 'Review code' },
      { name: 'fix', description: 'Fix errors' },
    ],
  });

  const permSelect = dom.elementsById.get('permSelect');
  assert.equal(permSelect.value, 'allowAll');
  assert.ok(
    permSelect.classList.contains('perm-bypass') || dom.allElements.some((el) => el.classList.contains('perm-bypass')),
    'allowAll mode must activate .perm-bypass class'
  );

  // modes & setMode
  const modeSelect = dom.elementsById.get('modeSelect');
  assert.ok(modeSelect.options.length >= 2, '#modeSelect must be populated from bootstrap/modes');
  dom.deliverHostMessage({
    type: 'modes',
    modes: {
      currentModeId: 'code',
      availableModes: [
        { id: 'ask', name: 'Ask' },
        { id: 'code', name: 'Code' },
      ],
    },
  });
  assert.equal(modeSelect.value, 'code');
  modeSelect.value = 'ask';
  modeSelect.dispatchEvent({ type: 'change' });
  assert.ok(postedFromWebview.some((m) => m.type === 'setMode' && m.modeId === 'ask'));

  // turnStart, thought, tool_call, DOM-only Markdown, turnEnd, stopBtn toggling
  const emptyState = dom.elementsById.get('emptyState');
  const stopBtn = dom.elementsById.get('stopBtn');
  assert.equal(computeEffectiveDisplay(stopBtn, cssRules), 'none');

  dom.deliverHostMessage({ type: 'turnStart', turnId: 't1', userText: 'Hello', attachments: [] });
  assert.ok(emptyState.classList.contains('hidden'), '#emptyState must receive .hidden once messages appear');
  assert.notEqual(computeEffectiveDisplay(stopBtn, cssRules), 'none');

  dom.deliverHostMessage({
    type: 'sessionUpdate',
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning steps' } },
  });
  dom.deliverHostMessage({
    type: 'sessionUpdate',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-ui-1',
      title: 'Read src/app.js',
      kind: 'read',
      status: 'completed',
      locations: [{ path: 'src/app.js', line: 10 }],
    },
  });
  dom.deliverHostMessage({
    type: 'sessionUpdate',
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: [
          '1. First item',
          '> Quoted note',
          '---',
          'See *emphasis* and [Safe](https://example.com) and [Bad](javascript:alert(1))',
        ].join('\n'),
      },
    },
  });
  dom.deliverHostMessage({ type: 'turnEnd', turnId: 't1', stopReason: 'end_turn' });
  assert.equal(computeEffectiveDisplay(stopBtn, cssRules), 'none');

  const messagesEl = dom.elementsById.get('messages');
  const allMsgNodes = [];
  (function walk(node) {
    allMsgNodes.push(node);
    for (const c of node.children || []) walk(c);
  })(messagesEl);
  assert.ok(allMsgNodes.some((n) => n.tagName === 'OL'), 'Markdown must render ordered lists <ol>');
  assert.ok(allMsgNodes.some((n) => n.tagName === 'BLOCKQUOTE'), 'Markdown must render <blockquote>');
  assert.ok(allMsgNodes.some((n) => n.tagName === 'HR'), 'Markdown must render <hr>');
  assert.ok(allMsgNodes.some((n) => n.tagName === 'EM'), 'Markdown must render <em>');
  assert.ok(
    allMsgNodes.some((n) => n.tagName === 'A' && n.getAttribute('href') === 'https://example.com'),
    'Markdown must render https:// links as <a>'
  );
  assert.equal(
    allMsgNodes.some((n) => n.tagName === 'A' && String(n.getAttribute('href') || '').startsWith('javascript:')),
    false,
    'Non-http(s) links must NEVER render as <a>'
  );
  assert.ok(
    allMsgNodes.some((n) => n.tagName === 'BUTTON' && /Copy/i.test(n.textContent || '')),
    'Assistant response footer must include Copy button'
  );

  // turnChanges -> Keep, Undo (data-role="undo-btn"), M/A badge, Diff
  dom.deliverHostMessage({
    type: 'turnChanges',
    turnId: 't1',
    undone: false,
    files: [
      { relPath: 'src/a.js', created: false },
      { relPath: 'src/b.js', created: true },
    ],
  });
  const changesBar = dom.elementsById.get('changesBar');
  const changesNodes = [];
  (function walkChanges(node) {
    changesNodes.push(node);
    for (const c of node.children || []) walkChanges(c);
  })(changesBar);
  assert.ok(changesNodes.some((n) => /2 files changed/i.test(n.textContent || '')));
  assert.ok(changesNodes.some((n) => n.tagName === 'BUTTON' && /Keep/i.test(n.textContent || '')));
  assert.ok(changesNodes.some((n) => n.tagName === 'BUTTON' && n.dataset && n.dataset.role === 'undo-btn'));
  assert.ok(changesNodes.some((n) => n.tagName === 'BUTTON' && /Diff/i.test(n.textContent || '')));

  // permissionRequest in auto mode with autoReasonLabel + コマンドも自動承認 (このセッション)
  permSelect.value = 'auto';
  permSelect.dispatchEvent({ type: 'change' });
  dom.deliverHostMessage({
    type: 'permissionRequest',
    permId: 'perm-ui-1',
    title: 'Run npm test',
    kind: 'execute',
    rawInput: '{"command":"npm test"}',
    permissionMode: 'auto',
    autoReason: 'disallowed_or_unknown_kind',
    autoReasonLabel: 'execute ツールのため手動承認が必要です (disallowed_or_unknown_kind)',
    options: [
      { optionId: 'reject-first', name: 'Reject', kind: 'reject_once' },
      { optionId: 'allow-opt', name: 'Allow once', kind: 'allow-once' },
    ],
  });
  const permBar = dom.elementsById.get('permBar');
  const permNodes = [];
  (function walkPerm(node) {
    permNodes.push(node);
    for (const c of node.children || []) walkPerm(c);
  })(permBar);
  assert.ok(permBar.textContent.includes('disallowed_or_unknown_kind'), '#permBar must display Auto pause reason');
  const bypassSessionBtn = permNodes.find(
    (n) => n.tagName === 'BUTTON' && n.textContent.includes('コマンドも自動承認 (このセッション)')
  );
  assert.ok(bypassSessionBtn, '#permBar must show コマンドも自動承認 (このセッション) button');
  bypassSessionBtn.click();
  const switchMsg = postedFromWebview.find((m) => m.type === 'switchToAllowAllSession');
  assert.ok(switchMsg, 'Clicking bypass button must post switchToAllowAllSession');
  assert.equal(switchMsg.optionId, 'allow-opt', 'Must use safe allow option, NOT blind opts[0] reject-first');

  // Keyboard navigation in #slashHints
  const promptInput = dom.elementsById.get('promptInput');
  promptInput.value = '/';
  promptInput.dispatchEvent({ type: 'input' });
  promptInput.dispatchEvent({ type: 'keydown', key: 'ArrowDown' });
  promptInput.dispatchEvent({ type: 'keydown', key: 'Enter' });
  assert.ok(promptInput.value.startsWith('/'), 'Keyboard selection on #slashHints must populate slash command');

  assert.deepEqual(dom.cspViolations, [], `Unexpected CSP/DOM violations: ${JSON.stringify(dom.cspViolations)}`);
});
