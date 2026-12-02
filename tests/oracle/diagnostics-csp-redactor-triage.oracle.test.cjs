'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');

const REPO_ROOT = path.resolve(__dirname, '../..');
const ACP_WEBVIEW_PATH = path.join(
  REPO_ROOT,
  'android/app/src/main/assets/kucode-tools/acp-webview.js'
);
const ACP_CLIENT_PATH = path.join(
  REPO_ROOT,
  'android/app/src/main/assets/kucode-tools/acp-client.js'
);

function loadAcpChatViewProvider(mockVscode) {
  delete require.cache[ACP_WEBVIEW_PATH];
  delete require.cache[ACP_CLIENT_PATH];
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'vscode') return mockVscode;
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    return require(ACP_WEBVIEW_PATH).AcpChatViewProvider;
  } finally {
    Module._load = origLoad;
  }
}

function createMockAcpAgentScript(tempDir) {
  const scriptPath = path.join(tempDir, 'mock-acp-diag-agent.cjs');
  const script = `'use strict';
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

let activePromptId = null;
let activeCancelTimer = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'Oracle Mock ACP', version: '1.0.0' },
        agentCapabilities: {},
        authMethods: [],
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'sess-diag-oracle-001',
        configOptions: [],
      },
    });
    return;
  }

  if (msg.method === 'session/cancel') {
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
    const text = ((msg.params && msg.params.prompt) || []).map((b) => b.text || '').join('\\n');

    if (text.includes('TRIGGER_CANCEL')) {
      activePromptId = msg.id;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'sess-diag-oracle-001',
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

    if (text.includes('TRIGGER_OAUTH_LOWER')) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32001,
          message:
            'OAuth redirect failed at https://accounts.google.com/o/oauth2/auth' +
            '?prompt=consent' +
            '&state=ok' +
            '&code_challenge=sec_cc_val_111' +
            '&code_verifier=sec_cv_val_222' +
            '&nonce=sec_nonce_val_333' +
            '&login_hint=sec_hint_val_444' +
            '&session_state=sec_sess_val_555' +
            '&device_code=sec_dev_val_666' +
            '&user_code=sec_usr_val_777' +
            '&oauth_verifier=sec_over_val_999' +
            '&oauth_token=sec_otok_val_888' +
            ' and https://accounts.google.com/frag#oauth_verifier=sec_over_frag_999' +
            ' (retry later)',
        },
      });
      return;
    }

    if (text.includes('TRIGGER_OAUTH_UPPER')) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32001,
          message:
            'OAuth upper failure at https://auth.example.com/authorize' +
            '?state=ok' +
            '&CODE_CHALLENGE=sec_CC_UPPER_1' +
            '&Code_Verifier=sec_CV_MIXED_2' +
            '&NONCE=sec_NONCE_UPPER_3' +
            '&Login_Hint=sec_HINT_MIXED_4' +
            '&SESSION_STATE=sec_SS_UPPER_5' +
            '&DEVICE_CODE=sec_DC_UPPER_6' +
            '&User_Code=sec_UC_MIXED_7' +
            '&OAuth_Verifier=sec_OV_MIXED_9' +
            '&OAUTH_TOKEN=sec_OT_UPPER_8' +
            ' and https://auth.example.com/frag#OAuth_Verifier=sec_OV_FRAG_10' +
            ' done',
        },
      });
      return;
    }

    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;
  fs.writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

function makeMockVscode(workspace, agentScript, { inspectValues = true } = {}) {
  const agentsConfig = {
    antigravity: {
      label: 'Mock ACP',
      command: process.execPath,
      args: [agentScript],
      env: {},
    },
  };
  return {
    workspace: {
      isTrusted: true,
      workspaceFolders: [{ uri: { fsPath: workspace } }],
      textDocuments: [],
      getConfiguration() {
        return {
          inspect(key) {
            if (!inspectValues) return { defaultValue: undefined };
            if (key === 'acp.defaultAgent') return { defaultValue: 'antigravity', globalValue: 'antigravity' };
            if (key === 'acp.permissionMode') return { defaultValue: 'ask', globalValue: 'ask' };
            if (key === 'acp.agents') return { defaultValue: {}, globalValue: agentsConfig };
            return { defaultValue: undefined };
          },
          get(key) {
            if (key === 'acp.defaultAgent') return 'antigravity';
            if (key === 'acp.permissionMode') return 'ask';
            if (key === 'acp.agents') return agentsConfig;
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
}

function stripScripts(html) {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
}

function extractTagAttributes(tagStr) {
  const attrs = new Map();
  const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  // Skip the tag name itself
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

    const selectors = splitSelectors(prelude);
    for (const sel of selectors) {
      rules.push({ selector: sel, decls, order: rules.length });
    }
  }
  return rules;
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
    const hasClass = el.classList && typeof el.classList.contains === 'function'
      ? el.classList.contains(cls)
      : (el.classList && typeof el.classList.has === 'function' ? el.classList.has(cls) : false);
    if (!hasClass) return null;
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
      // Unmodeled interactive/tree pseudo-classes (:hover, :focus, :active, etc.)
      return null;
    }
  }
  // Must have at least one matching token so unrelated rules like `div` don't match `button`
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
  const inlineDisplay = el.style && typeof el.style.display === 'string' ? el.style.display.trim() : '';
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

function buildHtmlElementSnapshot(htmlWithoutScript) {
  const map = new Map();
  const tagRe = /<([a-zA-Z0-9]+)\b([^>]*)>/g;
  let m;
  while ((m = tagRe.exec(htmlWithoutScript)) !== null) {
    const tag = m[1].toLowerCase();
    const attrs = extractTagAttributes(m[0]);
    const id = attrs.get('id');
    if (id) {
      map.set(id, { tag, attrs, rawTag: m[0] });
    }
  }
  return map;
}

function createWebviewDomSandbox(html, cssRules, onPostToExtension) {
  const htmlWithoutScript = stripScripts(html);
  const snapshot = buildHtmlElementSnapshot(htmlWithoutScript);
  const elements = new Map();
  const cspViolations = [];
  const activeTimers = new Set();
  const activeIntervals = new Set();
  const documentListeners = new Map();
  const windowListeners = new Map();
  let savedState = {};

  function makeElement(tag, id = '', initialAttrs = new Map()) {
    if (id && elements.has(id)) return elements.get(id);

    const attrStore = new Map(initialAttrs);
    const classSet = new Set(
      String(attrStore.get('class') || '')
        .split(/\s+/)
        .map((s) => s.trim())
        .filter(Boolean)
    );
    const listeners = new Map();
    const styleObj = {
      setProperty(prop, val) {
        const camel = String(prop).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        this[camel] = String(val);
        this[prop] = String(val);
      },
      removeProperty(prop) {
        const camel = String(prop).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        delete this[camel];
        delete this[prop];
      },
    };

    const el = {
      id,
      tagName: String(tag || 'div').toUpperCase(),
      value: attrStore.get('value') || '',
      textContent: '',
      innerHTML: '',
      title: attrStore.get('title') || '',
      hidden: attrStore.has('hidden'),
      disabled: attrStore.has('disabled'),
      checked: attrStore.has('checked'),
      type: attrStore.get('type') || '',
      dataset: {},
      style: styleObj,
      children: [],
      childNodes: [],
      parentNode: null,
      parentElement: null,
      scrollTop: 0,
      scrollHeight: 0,
      clientHeight: 0,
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
        child.parentNode = this;
        child.parentElement = this;
        this.childNodes.push(child);
        if (child.nodeType !== 3) this.children.push(child);
        return child;
      },
      insertBefore(child) {
        return this.appendChild(child);
      },
      removeChild(child) {
        this.childNodes = this.childNodes.filter((c) => c !== child);
        this.children = this.children.filter((c) => c !== child);
        return child;
      },
      replaceChildren(...nodes) {
        this.childNodes = [];
        this.children = [];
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
        if (sel && sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
        return null;
      },
      querySelectorAll() {
        return [];
      },
      closest() {
        return null;
      },
      matches() {
        return false;
      },
    };

    if (id) elements.set(id, el);
    return el;
  }

  for (const [id, info] of snapshot.entries()) {
    makeElement(info.tag, id, info.attrs);
  }

  const bodyEl = makeElement('body', '__body__');
  const htmlEl = makeElement('html', '__html__');
  const headEl = makeElement('head', '__head__');

  const documentObj = {
    body: bodyEl,
    documentElement: htmlEl,
    head: headEl,
    hidden: false,
    activeElement: null,
    getElementById(id) {
      return elements.get(id) || makeElement('div', id);
    },
    querySelector(sel) {
      if (sel && sel.startsWith('#')) return elements.get(sel.slice(1)) || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel && sel.startsWith('#')) {
        const found = elements.get(sel.slice(1));
        return found ? [found] : [];
      }
      return [];
    },
    createElement(tag) {
      return makeElement(tag);
    },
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
    navigator: { userAgent: 'KuCode-Oracle-WebView' },
    location: { href: 'vscode-webview://kucode-test/' },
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
          onPostToExtension(msg);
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
    elements,
    documentObj,
    windowObj,
    cspViolations,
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

async function waitFor(predicate, timeoutMs = 2000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = predicate();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

test('[AC-1] AcpChatViewProvider.buildWebviewHtml enforces strict nonce CSP with zero inline style attributes, covers #setupDesc/#permTitle/#stopBtn in CSS, and toggles #stopBtn cleanly when prompting starts/ends', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-diag-ac1-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const agentScript = createMockAcpAgentScript(base);
  const mockVscode = makeMockVscode(workspace, agentScript);
  const AcpChatViewProvider = loadAcpChatViewProvider(mockVscode);

  const provider = new AcpChatViewProvider({ extensionVersion: '0.10.1' });
  t.after(async () => {
    await provider.dispose();
  });

  const cspSource = 'vscode-webview://kucode-oracle-csp';
  const html = provider.buildWebviewHtml({ cspSource });
  assert.equal(typeof html, 'string');
  assert.ok(html.length > 0, 'buildWebviewHtml must return non-empty HTML');

  // 1. Strict CSP meta tag checks
  const cspMetaMatch = html.match(/<meta\b[^>]*http-equiv=["']Content-Security-Policy["'][^>]*>/i);
  assert.ok(cspMetaMatch, 'HTML must contain Content-Security-Policy meta tag');
  const cspAttrs = extractTagAttributes(cspMetaMatch[0]);
  const cspContent = cspAttrs.get('content') || '';

  assert.match(cspContent, /default-src\s+'none'/i, 'CSP must include default-src none');
  assert.equal(/'unsafe-inline'/i.test(cspContent), false, 'CSP MUST NOT contain unsafe-inline');
  assert.equal(/'unsafe-hashes'/i.test(cspContent), false, 'CSP MUST NOT contain unsafe-hashes');

  const styleSrcMatch = cspContent.match(/style-src\s+([^;]+)/i);
  assert.ok(styleSrcMatch, 'CSP must define style-src');
  assert.ok(
    styleSrcMatch[1].includes(cspSource),
    `style-src must include cspSource (${cspSource}), got: ${styleSrcMatch[1]}`
  );
  const styleNonceMatch = styleSrcMatch[1].match(/'nonce-([A-Za-z0-9+/=_-]+)'/);
  assert.ok(styleNonceMatch, `style-src must require nonce, got: ${styleSrcMatch[1]}`);

  const scriptSrcMatch = cspContent.match(/script-src\s+([^;]+)/i);
  assert.ok(scriptSrcMatch, 'CSP must define script-src');
  const scriptNonceMatch = scriptSrcMatch[1].match(/'nonce-([A-Za-z0-9+/=_-]+)'/);
  assert.ok(scriptNonceMatch, `script-src must require nonce, got: ${scriptSrcMatch[1]}`);
  assert.equal(scriptNonceMatch[1], styleNonceMatch[1], 'CSP style-src and script-src nonces must match');
  const cspNonce = scriptNonceMatch[1];

  // 2. Zero inline style="..." or style='...' attributes anywhere outside <script>...</script>
  const htmlWithoutScript = stripScripts(html);
  const inlineStyleMatches = htmlWithoutScript.match(/\sstyle\s*=\s*["'][^"']*["']/gi) || [];
  assert.deepEqual(
    inlineStyleMatches,
    [],
    `HTML markup outside <script> MUST have zero inline style attributes, found: ${JSON.stringify(inlineStyleMatches)}`
  );

  // Verify target elements exist and carry zero inline style attributes
  const elementSnapshot = buildHtmlElementSnapshot(htmlWithoutScript);
  for (const requiredId of ['setupDesc', 'permTitle', 'stopBtn']) {
    assert.ok(elementSnapshot.has(requiredId), `Expected element #${requiredId} in HTML`);
    assert.equal(
      elementSnapshot.get(requiredId).attrs.has('style'),
      false,
      `#${requiredId} MUST NOT have an inline style attribute`
    );
  }

  // 3. Verify <style nonce="..."> defines CSS rules for #setupDesc, #permTitle, and #stopBtn (hidden by default)
  const styleBlockRe = /<style\b([^>]*)>([\s\S]*?)<\/style>/gi;
  const styleBlocks = [];
  let sm;
  while ((sm = styleBlockRe.exec(htmlWithoutScript)) !== null) {
    const attrs = extractTagAttributes(`<style ${sm[1]}>`);
    assert.equal(attrs.get('nonce'), cspNonce, '<style> tag must carry matching CSP nonce');
    styleBlocks.push(sm[2]);
  }
  assert.ok(styleBlocks.length >= 1, 'HTML must contain at least one <style nonce="..."> block');

  const cssRules = parseCssRules(styleBlocks.join('\n'));
  const makeSnapshotElement = (id) => {
    const info = elementSnapshot.get(id);
    const classSet = new Set(String(info.attrs.get('class') || '').split(/\s+/).filter(Boolean));
    return {
      id,
      tagName: info.tag.toUpperCase(),
      classList: { contains: (cls) => classSet.has(cls) },
      hidden: info.attrs.has('hidden'),
      disabled: false,
      hasAttribute: (k) => info.attrs.has(k),
      getAttribute: (k) => info.attrs.get(k) ?? null,
    };
  };
  const dummySetupDesc = makeSnapshotElement('setupDesc');
  const dummyPermTitle = makeSnapshotElement('permTitle');
  const dummyStopBtn = makeSnapshotElement('stopBtn');

  const setupDecls = collectBaseDeclarationsForElement(dummySetupDesc, cssRules);
  assert.equal(setupDecls.get('font-size'), '12px', '#setupDesc CSS rule must set font-size: 12px');
  assert.match(
    setupDecls.get('color') || '',
    /^(#9ca3af|var\(--muted\))$/i,
    `#setupDesc CSS rule must set muted color (#9ca3af or var(--muted)), got: ${setupDecls.get('color')}`
  );
  assert.equal(setupDecls.get('white-space'), 'pre-wrap', '#setupDesc CSS rule must set white-space: pre-wrap');

  const permDecls = collectBaseDeclarationsForElement(dummyPermTitle, cssRules);
  assert.match(
    permDecls.get('color') || '',
    /^(#fbbf24|var\(--warn\))$/i,
    `#permTitle CSS rule must set warning color (#fbbf24 or var(--warn)), got: ${permDecls.get('color')}`
  );
  assert.match(
    permDecls.get('font-weight') || '',
    /^(600|bold)$/i,
    `#permTitle CSS rule must set font-weight: 600, got: ${permDecls.get('font-weight')}`
  );

  assert.equal(
    computeEffectiveDisplay(dummyStopBtn, cssRules),
    'none',
    '#stopBtn must be hidden by default (display: none) via CSS'
  );

  // 4. Verify script syntax + runtime #stopBtn visibility toggling via AcpChatViewProvider & WebView DOM
  const scriptMatch = html.match(/<script\b([^>]*)>([\s\S]*?)<\/script>/i);
  assert.ok(scriptMatch, 'Expected <script> block in HTML');
  const scriptAttrs = extractTagAttributes(`<script ${scriptMatch[1]}>`);
  assert.equal(scriptAttrs.get('nonce'), cspNonce, '<script> tag must carry matching CSP nonce');
  assert.doesNotThrow(() => new Function(scriptMatch[2]), 'Webview script must be syntactically valid JS');

  const postedMessages = [];
  let hostMessageListener = null;
  let domBridge = null;

  const webviewView = {
    webview: {
      cspSource,
      html: '',
      options: {},
      postMessage(msg) {
        postedMessages.push(msg);
        if (domBridge) {
          domBridge.deliverHostMessage(msg);
        }
      },
      onDidReceiveMessage(fn) {
        hostMessageListener = fn;
        return { dispose() {} };
      },
    },
    onDidDispose() {
      return { dispose() {} };
    },
    show() {},
  };

  provider.resolveWebviewView(webviewView);
  const renderedHtml = webviewView.webview.html;
  const renderedScriptMatch = renderedHtml.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i);
  const renderedStyleBlocks = [];
  const rStyleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
  let rsm;
  while ((rsm = rStyleRe.exec(stripScripts(renderedHtml))) !== null) {
    renderedStyleBlocks.push(rsm[1]);
  }
  const renderedCssRules = parseCssRules(renderedStyleBlocks.join('\n'));

  domBridge = createWebviewDomSandbox(renderedHtml, renderedCssRules, (msgFromWebview) => {
    if (hostMessageListener) hostMessageListener(msgFromWebview);
  });
  t.after(() => domBridge.cleanup());

  vm.runInNewContext(renderedScriptMatch[1], domBridge.sandbox);
  domBridge.documentObj.dispatchEvent('DOMContentLoaded');
  domBridge.windowObj.dispatchEvent('load');

  const stopBtnEl = domBridge.elements.get('stopBtn');
  assert.ok(stopBtnEl, 'stopBtn element must exist in webview DOM');

  // Initial load: #stopBtn must be hidden
  assert.equal(
    computeEffectiveDisplay(stopBtnEl, renderedCssRules),
    'none',
    '#stopBtn must be hidden on initial WebView load'
  );

  // Connect to mock ACP agent
  if (!postedMessages.some((m) => m.type === 'bootstrap')) {
    hostMessageListener({ type: 'ready' });
  }
  await waitFor(() => postedMessages.some((m) => m.type === 'bootstrap'), 1500, 'bootstrap');
  hostMessageListener({ type: 'connect' });
  await waitFor(() => postedMessages.some((m) => m.type === 'status' && m.state === 'connected'), 1500, 'connected');

  assert.equal(
    computeEffectiveDisplay(stopBtnEl, renderedCssRules),
    'none',
    '#stopBtn must remain hidden when connected and idle'
  );

  // Start an active turn that waits on TRIGGER_CANCEL
  hostMessageListener({ type: 'sendPrompt', text: 'TRIGGER_CANCEL' });
  await waitFor(
    () =>
      postedMessages.some(
        (m) =>
          m.type === 'sessionUpdate' &&
          m.update &&
          m.update.sessionUpdate === 'agent_message_chunk'
      ),
    1500,
    'in-flight agent chunk'
  );

  // If the webview only toggles prompting state on composer UI submission (rather than host turnStart),
  // cancel first and trigger via composer button as well; otherwise verify directly.
  let activeDisplay = computeEffectiveDisplay(stopBtnEl, renderedCssRules);
  if (activeDisplay === 'none' && !postedMessages.some((m) => m.type === 'turnStart')) {
    hostMessageListener({ type: 'cancel' });
    hostMessageListener({ type: 'cancelPrompt' });
    await waitFor(() => postedMessages.some((m) => m.type === 'turnEnd'), 1500, 'turnEnd before UI send');
    const promptInputEl = Array.from(domBridge.elements.values()).find((e) => e.tagName === 'TEXTAREA');
    if (promptInputEl) {
      promptInputEl.value = 'TRIGGER_CANCEL';
      const preSendCount = postedMessages.length;
      for (const el of domBridge.elements.values()) {
        if (el.tagName === 'BUTTON' && el.id !== 'stopBtn') {
          el.click();
          if (postedMessages.length > preSendCount) break;
        }
      }
      await waitFor(
        () =>
          postedMessages.slice(preSendCount).some(
            (m) =>
              m.type === 'sessionUpdate' &&
              m.update &&
              m.update.sessionUpdate === 'agent_message_chunk'
          ),
        1500,
        'in-flight UI prompt chunk'
      );
      activeDisplay = computeEffectiveDisplay(stopBtnEl, renderedCssRules);
    }
  }

  assert.notEqual(
    activeDisplay,
    'none',
    '#stopBtn must become visible while prompting is active (must not revert to display: none via inline style="")'
  );

  // Clicking #stopBtn cancels the active turn and hides #stopBtn again on turnEnd
  const turnEndBeforeStop = postedMessages.filter((m) => m.type === 'turnEnd').length;
  stopBtnEl.click();
  await waitFor(
    () => postedMessages.filter((m) => m.type === 'turnEnd').length > turnEndBeforeStop,
    1500,
    'turnEnd after clicking #stopBtn'
  );

  assert.equal(
    computeEffectiveDisplay(stopBtnEl, renderedCssRules),
    'none',
    '#stopBtn must be hidden again after prompting ends'
  );
  assert.deepEqual(
    domBridge.cspViolations,
    [],
    `Webview script must not call setAttribute("style", ...), saw: ${JSON.stringify(domBridge.cspViolations)}`
  );
});

test('[AC-2] AcpChatViewProvider redacts all OAuth/PKCE query and fragment parameters in acp.turn error span statusMessage while preserving non-secret text', async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-diag-ac2-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));

  const workspace = path.join(base, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const agentScript = createMockAcpAgentScript(base);
  const mockVscode = makeMockVscode(workspace, agentScript);
  const AcpChatViewProvider = loadAcpChatViewProvider(mockVscode);

  const reportedSpans = [];
  const postedMessages = [];
  let messageListener = null;

  const provider = new AcpChatViewProvider({
    extensionVersion: '0.10.1',
    reportHostSpan: async (span) => {
      reportedSpans.push(span);
    },
  });
  t.after(async () => {
    await provider.dispose();
  });

  provider.resolveWebviewView({
    webview: {
      cspSource: 'vscode-webview://kucode-oracle-csp',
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
    onDidDispose() {
      return { dispose() {} };
    },
    show() {},
  });

  messageListener({ type: 'connect' });
  await waitFor(() => postedMessages.some((m) => m.type === 'status' && m.state === 'connected'), 1500, 'connected');

  // 1. Lowercase OAuth/PKCE query + fragment parameters
  messageListener({ type: 'sendPrompt', text: 'TRIGGER_OAUTH_LOWER' });
  await waitFor(() => reportedSpans.some((s) => s.name === 'acp.turn' && s.status === 'ERROR'), 1500, 'lower ERROR span');

  const lowerSpan = reportedSpans.find((s) => s.name === 'acp.turn' && s.status === 'ERROR');
  assert.ok(lowerSpan, 'Expected ERROR acp.turn span');
  assert.equal(typeof lowerSpan.statusMessage, 'string');

  const lowerSecrets = [
    'sec_cc_val_111',
    'sec_cv_val_222',
    'sec_nonce_val_333',
    'sec_hint_val_444',
    'sec_sess_val_555',
    'sec_dev_val_666',
    'sec_usr_val_777',
    'sec_otok_val_888',
    'sec_over_val_999',
    'sec_over_frag_999',
  ];
  for (const secret of lowerSecrets) {
    assert.equal(
      lowerSpan.statusMessage.includes(secret),
      false,
      `acp.turn statusMessage leaked OAuth/PKCE secret '${secret}': ${lowerSpan.statusMessage}`
    );
  }
  assert.match(lowerSpan.statusMessage, /\[REDACTED\]/);
  assert.ok(
    lowerSpan.statusMessage.includes('OAuth redirect failed at https://accounts.google.com/o/oauth2/auth'),
    `Non-secret prefix must be preserved, got: ${lowerSpan.statusMessage}`
  );
  assert.ok(
    lowerSpan.statusMessage.includes('prompt=consent'),
    `Non-secret query param prompt=consent must be preserved, got: ${lowerSpan.statusMessage}`
  );
  assert.ok(
    lowerSpan.statusMessage.includes('state=ok'),
    `Benign state=ok must be preserved, got: ${lowerSpan.statusMessage}`
  );
  assert.ok(
    lowerSpan.statusMessage.includes('(retry later)'),
    `Non-secret trailing text must be preserved, got: ${lowerSpan.statusMessage}`
  );

  // 2. Case-insensitive uppercase / mixed-case OAuth/PKCE parameter names
  const prevSpanCount = reportedSpans.length;
  messageListener({ type: 'sendPrompt', text: 'TRIGGER_OAUTH_UPPER' });
  await waitFor(
    () => reportedSpans.length > prevSpanCount && reportedSpans[reportedSpans.length - 1].name === 'acp.turn',
    1500,
    'upper ERROR span'
  );

  const upperSpan = reportedSpans[reportedSpans.length - 1];
  assert.equal(upperSpan.status, 'ERROR');
  const upperSecrets = [
    'sec_CC_UPPER_1',
    'sec_CV_MIXED_2',
    'sec_NONCE_UPPER_3',
    'sec_HINT_MIXED_4',
    'sec_SS_UPPER_5',
    'sec_DC_UPPER_6',
    'sec_UC_MIXED_7',
    'sec_OT_UPPER_8',
    'sec_OV_MIXED_9',
    'sec_OV_FRAG_10',
  ];
  for (const secret of upperSecrets) {
    assert.equal(
      upperSpan.statusMessage.includes(secret),
      false,
      `acp.turn statusMessage leaked mixed-case OAuth/PKCE secret '${secret}': ${upperSpan.statusMessage}`
    );
  }
  assert.ok(upperSpan.statusMessage.includes('OAuth upper failure at https://auth.example.com/authorize'));
  assert.ok(upperSpan.statusMessage.includes('state=ok'));
  assert.ok(upperSpan.statusMessage.includes('done'));
});
