'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const vm = require('node:vm');
const { execFile } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const execFileAsync = util.promisify(execFile);

const REPO_ROOT = path.resolve(__dirname, '../..');
const ASSETS_DIR = path.join(REPO_ROOT, 'android/app/src/main/assets');
const BOOT_HTML_PATH = path.join(ASSETS_DIR, 'boot.html');
const CLI_PATH = path.join(ASSETS_DIR, 'kucode-cli.cjs');
const TOOLS_DIR = path.join(ASSETS_DIR, 'kucode-tools');
const ANDROID_EXT_DIR = path.join(ASSETS_DIR, 'kucode-android');
const VERIFY_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/aura-real-device-verify.sh');
const TRIAGE_SCRIPT_PATH = path.join(REPO_ROOT, 'scripts/otlp-triage.mjs');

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

function buildCleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined || v === null) delete env[k];
    else env[k] = String(v);
  }
  return env;
}


async function execFileCollect(cmd, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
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

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function createIsolatedPosixBin(binDir, extraTools = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const utils = [
    'bash',
    'sh',
    'cat',
    'cp',
    'date',
    'dirname',
    'basename',
    'mkdir',
    'mktemp',
    'printf',
    'realpath',
    'rm',
    'tee',
    'timeout',
    'tr',
    'awk',
    'grep',
    'find',
    'sort',
    'head',
    'tail',
    'sha256sum',
    'wc',
    'seq',
    'sleep',
    'mv',
    'env',
    'chmod',
    'sed',
  ];
  for (const u of utils) {
    for (const dir of ['/usr/bin', '/bin']) {
      const target = path.join(dir, u);
      if (fs.existsSync(target)) {
        const dest = path.join(binDir, u);
        if (!fs.existsSync(dest)) fs.symlinkSync(target, dest);
        break;
      }
    }
  }
  for (const [name, content] of Object.entries(extraTools)) {
    writeExecutable(path.join(binDir, name), content);
  }
}

function sha256File(absPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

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

function createBootDomSandbox(html, cssRules, kuCodeHost) {
  const htmlNoScript = stripScripts(html);
  const elementsById = new Map();
  const cspViolations = [];
  const activeTimers = new Set();
  const activeIntervals = new Set();

  const tagRe = /<([a-zA-Z0-9]+)\b([^>]*)>/g;
  const staticTags = [];
  let tm;
  while ((tm = tagRe.exec(htmlNoScript)) !== null) {
    const tag = tm[1].toLowerCase();
    const attrs = extractTagAttributes(tm[0]);
    const id = attrs.get('id') || '';
    staticTags.push({ tag, id, attrs });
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
        cspViolations.push(`el.style.${String(prop)} = ${JSON.stringify(value)} on #${id || tag}`);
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
      type: attrStore.get('type') || '',
      hidden: attrStore.has('hidden'),
      disabled: attrStore.has('disabled'),
      checked: attrStore.has('checked'),
      dataset: {},
      style: styleProxy,
      options: [],
      children: [],
      childNodes: [],
      parentNode: null,
      parentElement: null,
      get innerHTML() {
        return innerHtmlVal;
      },
      set innerHTML(val) {
        cspViolations.push(`innerHTML write on #${id || tag}`);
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
      get className() {
        return Array.from(classSet).join(' ');
      },
      set className(val) {
        classSet.clear();
        for (const t of String(val || '').split(/\s+/)) {
          if (t) classSet.add(t);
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
          const k = String(token);
          if (force === undefined) {
            if (classSet.has(k)) {
              classSet.delete(k);
              return false;
            }
            classSet.add(k);
            return true;
          }
          if (force) classSet.add(k);
          else classSet.delete(k);
          return Boolean(force);
        },
      },
      setAttribute(name, value) {
        const k = String(name).toLowerCase();
        const v = String(value);
        if (k === 'style') cspViolations.push(`setAttribute("style", ...) on #${id || tag}`);
        attrStore.set(k, v);
        if (k === 'class') this.className = v;
        if (k === 'hidden') this.hidden = true;
        if (k === 'disabled') this.disabled = true;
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
        if (child.nodeType !== 3) {
          this.children.push(child);
          if (this.tagName === 'SELECT' && child.tagName === 'OPTION') {
            this.options.push(child);
            if (!this.value && this.options.length === 1) this.value = child.value;
          }
        }
        return child;
      },
      replaceChildren(...nodes) {
        this.childNodes = [];
        this.children = [];
        this.options = [];
        for (const n of nodes) this.appendChild(n);
      },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent(ev) {
        const evt = typeof ev === 'string' ? { type: ev, target: this } : { target: this, preventDefault() {}, ...ev };
        for (const fn of listeners.get(evt.type) || []) fn.call(this, evt);
        return true;
      },
      click() {
        this.dispatchEvent({ type: 'click' });
      },
      closest() {
        return null;
      },
      querySelector(sel) {
        if (sel && sel.startsWith('#')) return elementsById.get(sel.slice(1)) || null;
        return null;
      },
      querySelectorAll(sel) {
        if (sel && sel.startsWith('#')) {
          const found = elementsById.get(sel.slice(1));
          return found ? [found] : [];
        }
        return [];
      },
    };
    if (id) elementsById.set(id, el);
    return el;
  }

  for (const info of staticTags) {
    makeElement(info.tag, info.id, info.attrs);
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

  const documentObj = {
    hidden: false,
    title: 'KuCode',
    body: makeElement('body', '__body__'),
    getElementById(id) {
      return elementsById.get(id) || makeElement('div', id);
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
    querySelector(sel) {
      if (sel && sel.startsWith('#')) return elementsById.get(sel.slice(1)) || null;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    addEventListener() {},
  };

  const windowObj = {
    document: documentObj,
    KuCodeHost: kuCodeHost,
    confirm: () => true,
    navigator: {},
    location: { href: 'file:///android_asset/boot.html' },
    addEventListener() {},
    getComputedStyle(el) {
      let display = el.tagName === 'BUTTON' ? 'inline-block' : 'block';
      for (const rule of cssRules) {
        if (!rule.decls.has('display')) continue;
        if (rule.selector === `#${el.id}`) display = rule.decls.get('display');
        else if (rule.selector.startsWith(`#${el.id}.`)) {
          const cls = rule.selector.slice(el.id.length + 2);
          if (el.classList.contains(cls)) display = rule.decls.get('display');
        } else if (rule.selector.startsWith('.')) {
          const cls = rule.selector.slice(1);
          if (el.classList.contains(cls)) display = rule.decls.get('display');
        }
      }
      return { display };
    },
  };
  windowObj.window = windowObj;

  function setTimeoutWrap(fn, ms, ...args) {
    const id = setTimeout(() => {
      activeTimers.delete(id);
      fn(...args);
    }, ms);
    activeTimers.add(id);
    return id;
  }
  function clearTimeoutWrap(id) {
    activeTimers.delete(id);
    clearTimeout(id);
  }
  function setIntervalWrap(fn, ms, ...args) {
    const id = setInterval(fn, ms, ...args);
    activeIntervals.add(id);
    return id;
  }
  function clearIntervalWrap(id) {
    activeIntervals.delete(id);
    clearInterval(id);
  }

  const sandbox = {
    console,
    JSON,
    Math,
    Date,
    Array,
    String,
    Boolean,
    Number,
    RegExp,
    document: documentObj,
    window: windowObj,
    navigator: windowObj.navigator,
    setTimeout: setTimeoutWrap,
    clearTimeout: clearTimeoutWrap,
    setInterval: setIntervalWrap,
    clearInterval: clearIntervalWrap,
  };

  return {
    sandbox,
    elementsById,
    windowObj,
    cspViolations,
    cleanup() {
      for (const id of activeTimers) clearTimeout(id);
      for (const id of activeIntervals) clearInterval(id);
      activeTimers.clear();
      activeIntervals.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// [AC-1] Retirement of DiagnosticsRunner & Legacy In-Memory Log Buffer / UI
// ---------------------------------------------------------------------------
test('[AC-1] DiagnosticsRunner & DiagnosticsRunnerTest are deleted and boot.html removes legacy diagnostics/logs cards while preserving Flight Recorder, OTLP, Mini CLI & strict CSP/DOM safety', (t) => {
  const diagRunnerKt = path.join(REPO_ROOT, 'android/app/src/main/java/dev/koduki/kucode/DiagnosticsRunner.kt');
  const diagRunnerTestKt = path.join(REPO_ROOT, 'android/app/src/test/java/dev/koduki/kucode/DiagnosticsRunnerTest.kt');
  assert.equal(fs.existsSync(diagRunnerKt), false, 'DiagnosticsRunner.kt must be deleted');
  assert.equal(fs.existsSync(diagRunnerTestKt), false, 'DiagnosticsRunnerTest.kt must be deleted');

  const html = fs.readFileSync(BOOT_HTML_PATH, 'utf8');
  const htmlNoScript = stripScripts(html);
  const scriptMatch = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/i);
  assert.ok(scriptMatch, 'boot.html must contain an inline <script>');
  const scriptSrc = scriptMatch[1];
  assert.doesNotThrow(() => new Function(scriptSrc), 'boot.html <script> must be valid JS');

  // Legacy UI elements and bridge calls must be completely absent
  for (const removedId of ['runDiagBtn', 'copyDiagBtn', 'diagOutput', 'refreshLogsBtn', 'copyLogsBtn', 'logsBox']) {
    const idRe = new RegExp(`id\\s*=\\s*["']${removedId}["']|\\b${removedId}\\b`);
    assert.equal(idRe.test(html), false, `boot.html must omit legacy #${removedId}`);
  }
  for (const removedCall of ['KuCodeHost.getLogs', 'KuCodeHost.clearLogs', 'KuCodeHost.startDiagnostics', '__onDiagnosticsCompleted']) {
    assert.equal(html.includes(removedCall), false, `boot.html must omit legacy ${removedCall}`);
  }

  // Retained Flight Recorder, banners, OTLP, Mini CLI, and license controls
  for (const retainedId of [
    'batteryWarnBanner',
    'batterySettingsBtn',
    'abnormalBanner',
    'openAbnormalBtn',
    'sessionSelect',
    'sessionFormatSelect',
    'loadSessionBtn',
    'copySessionBtn',
    'exportSessionBtn',
    'shareDiagnosticBtn',
    'flushOtlpBtn',
  ]) {
    assert.match(htmlNoScript, new RegExp(`id\\s*=\\s*["']${retainedId}["']`), `boot.html must retain #${retainedId}`);
  }
  for (const fmt of ['ai', 'raw', 'json', 'otlp']) {
    assert.match(
      htmlNoScript,
      new RegExp(`id=["']sessionFormatSelect["'][\\s\\S]*?<option\\b[^>]*value=["']${fmt}["']`, 'i'),
      `#sessionFormatSelect must include option '${fmt}'`
    );
  }
  assert.match(htmlNoScript, /<input\b[^>]*type=["']password["'][^>]*>/i, 'OTLP auth input must remain masked');
  assert.match(htmlNoScript, /kucode\s+doctor/, 'boot.html Mini CLI hint must reference kucode doctor');
  assert.match(htmlNoScript, /kucode\s+logs/, 'boot.html Mini CLI hint must reference kucode logs');

  // Strict CSP & DOM safety checks
  assert.deepEqual(htmlNoScript.match(/\sstyle\s*=\s*["'][^"']*["']/gi) || [], [], 'boot.html must contain zero inline style attributes');
  assert.equal(/\.innerHTML\b|\.outerHTML\b|\.insertAdjacentHTML\b|\bdocument\.write\b/.test(scriptSrc), false, 'boot.html script must not use innerHTML/outerHTML/insertAdjacentHTML/document.write');
  assert.equal(/\.style\.[a-zA-Z]|setAttribute\s*\(\s*['"]style['"]/.test(scriptSrc), false, 'boot.html script must not write inline styles');

  // Execute boot.html script inside strict DOM sandbox WITHOUT getLogs / clearLogs / startDiagnostics
  const styleBlocks = [...htmlNoScript.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);
  const cssRules = parseCssRules(styleBlocks.join('\n'));
  const hostCalls = {
    listSessions: 0,
    getOtlpConfig: 0,
    flushOtlpOutbox: 0,
    exportCalls: [],
  };
  const kuCodeHost = {
    getStatus: () => JSON.stringify({
      state: 'READY',
      message: 'ready',
      progress: 100,
      hasAllFilesAccess: true,
      batteryOptIgnored: true,
      notificationsEnabled: true,
    }),
    listSessions() {
      hostCalls.listSessions++;
      return JSON.stringify({
        previousAbnormalSessionId: '20261207-001000-dead',
        sessions: [
          { sessionId: '20261207-010000-cafe', status: 'RUNNING', isCurrentSession: true, errorCount: 0, warnCount: 0 },
          { sessionId: '20261207-001000-dead', status: 'ENDED_ABNORMALLY', isCurrentSession: false, errorCount: 2, warnCount: 1 },
        ],
      });
    },
    getOtlpConfig() {
      hostCalls.getOtlpConfig++;
      return JSON.stringify({
        enabled: true,
        endpointUrl: 'https://otlp.example.com',
        granularity: 'summary-and-errors',
        unmeteredOnly: true,
        authHeaderName: 'Authorization',
        hasAuthHeader: true,
        authHeaderPreview: 'Bea***',
        outboxPendingCount: 1,
      });
    },
    saveOtlpConfig: (raw) => JSON.stringify({ ok: true, config: JSON.parse(raw) }),
    flushOtlpOutbox: () => { hostCalls.flushOtlpOutbox++; },
    exportSessionReportWithFormat: (selector, format) => { hostCalls.exportCalls.push({ selector, format }); },
    loadSessionReport: () => {},
    shareDiagnostic: () => {},
    openBatterySettings: () => {},
    readLicenseAsset: () => 'MIT',
    startCommand: () => {},
    copyToClipboard: () => true,
  };

  const dom = createBootDomSandbox(html, cssRules, kuCodeHost);
  t.after(() => dom.cleanup());
  vm.runInNewContext(scriptSrc, dom.sandbox);

  assert.ok(hostCalls.listSessions >= 1, 'boot.html must call KuCodeHost.listSessions() on init');
  assert.ok(hostCalls.getOtlpConfig >= 1, 'boot.html must call KuCodeHost.getOtlpConfig() on init');
  assert.equal(typeof dom.windowObj.__onOtlpFlushResult, 'function');

  // Toggle battery banner via __onHostStatus
  dom.windowObj.__onHostStatus({
    state: 'READY',
    message: 'ready',
    progress: 100,
    hasAllFilesAccess: true,
    batteryOptIgnored: false,
    notificationsEnabled: true,
  });
  const batBanner = dom.elementsById.get('batteryWarnBanner');
  assert.notEqual(dom.windowObj.getComputedStyle(batBanner).display, 'none', '#batteryWarnBanner must become visible when batteryOptIgnored === false');

  dom.elementsById.get('sessionSelect').value = '20261207-010000-cafe';
  dom.elementsById.get('sessionFormatSelect').value = 'otlp';
  dom.elementsById.get('exportSessionBtn').click();
  assert.deepEqual(hostCalls.exportCalls, [{ selector: '20261207-010000-cafe', format: 'otlp' }]);

  dom.elementsById.get('flushOtlpBtn').click();
  assert.equal(hostCalls.flushOtlpOutbox, 1);
  assert.deepEqual(dom.cspViolations, [], `Unexpected CSP violations: ${JSON.stringify(dom.cspViolations)}`);
});

// ---------------------------------------------------------------------------
// [AC-2] Unified kucode doctor CLI & Merged Runtime Probes (kucode-cli.cjs)
// ---------------------------------------------------------------------------
test('[AC-2] runtime-probes.cjs & tests/runtime-probes.test.cjs are removed and kucode-cli.cjs exports checkWatcher, checkPty, doctor, and backward-compatible sdk doctor', async (t) => {
  assert.equal(fs.existsSync(path.join(ASSETS_DIR, 'runtime-probes.cjs')), false, 'runtime-probes.cjs must be deleted');
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'tests/runtime-probes.test.cjs')), false, 'tests/runtime-probes.test.cjs must be deleted');

  const cli = require(CLI_PATH);
  assert.equal(typeof cli.checkWatcher, 'function', 'kucode-cli.cjs must export checkWatcher');
  assert.equal(typeof cli.checkPty, 'function', 'kucode-cli.cjs must export checkPty');
  assert.equal(typeof cli.doctor, 'function', 'kucode-cli.cjs must export doctor');
  assert.equal(typeof cli.main, 'function', 'kucode-cli.cjs must preserve main');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-oracle-ac2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. checkWatcher happy path & timeout cleanup
  const wsDir = path.join(tmp, 'ws-watch');
  fs.mkdirSync(wsDir, { recursive: true });
  let watcherUnsubscribed = 0;
  const happyWatcher = {
    async subscribe(dir, cb) {
      const iv = setInterval(() => {
        const hit = fs.readdirSync(dir).find((f) => f.startsWith('.kucode-watch-'));
        if (hit) {
          clearInterval(iv);
          cb(null, [{ type: 'create', path: path.join(dir, hit) }]);
        }
      }, 10);
      return {
        async unsubscribe() {
          clearInterval(iv);
          watcherUnsubscribed++;
        },
      };
    },
  };
  await cli.checkWatcher(happyWatcher, wsDir, 2000);
  assert.equal(watcherUnsubscribed, 1);
  assert.deepEqual(fs.readdirSync(wsDir), [], 'checkWatcher must clean up temp watch file');

  let failWatcherUnsubscribed = 0;
  const silentWatcher = {
    async subscribe() {
      return {
        async unsubscribe() {
          failWatcherUnsubscribed++;
        },
      };
    },
  };
  await assert.rejects(() => cli.checkWatcher(silentWatcher, wsDir, 80), /timed?\s*out/i);
  assert.equal(failWatcherUnsubscribed, 1);
  assert.deepEqual(fs.readdirSync(wsDir), [], 'checkWatcher timeout must clean up temp watch file');

  await assert.rejects(
    () => cli.checkWatcher({ async subscribe() { throw new Error('inotify denied'); } }, wsDir, 1000),
    /inotify denied/
  );
  assert.deepEqual(fs.readdirSync(wsDir), []);

  // 2. checkPty happy path (resize + stty size + sentinel) & failure cleanup
  let ptyKillCount = 0;
  let lastResize = null;
  const happyPty = {
    spawn(_shell, _args, _opts) {
      let dataListener = null;
      let cols = 80;
      let rows = 24;
      return {
        onData(cb) {
          dataListener = cb;
          return { dispose() {} };
        },
        resize(c, r) {
          cols = c;
          rows = r;
          lastResize = { cols: c, rows: r };
        },
        write(input) {
          if (!dataListener) return;
          const str = String(input || '');
          setTimeout(() => {
            if (/stty\s+size/.test(str)) {
              dataListener(`${rows} ${cols}\r\n`);
            }
            const tokens = [...str.matchAll(/(?:echo|printf)\s+(?:['"][^'"]*['"]\s+)?['"]?([A-Za-z0-9_.:-]+)['"]?/g)]
              .map((m) => m[1])
              .filter((tok) => tok && tok !== 'size');
            for (const tok of tokens) {
              dataListener(`${tok}\r\n`);
            }
            // Fallback: echo non-control tokens in case checkPty uses custom shell echo syntax
            const kucodeTok = str.match(/(__?kucode[^\s'";&|]*)/i);
            if (kucodeTok) dataListener(`${kucodeTok[1]}\r\n`);
          }, 5);
        },
        kill() {
          ptyKillCount++;
        },
      };
    },
  };
  await cli.checkPty(happyPty, 2000);
  assert.deepEqual(lastResize, { cols: 100, rows: 30 }, 'checkPty must resize PTY to 100x30');
  assert.equal(ptyKillCount, 1, 'checkPty must kill spawned PTY in finally');

  let badPtyKilled = 0;
  const wrongSizePty = {
    spawn() {
      let dataListener = null;
      return {
        onData(cb) { dataListener = cb; return { dispose() {} }; },
        resize() {},
        write() {
          if (dataListener) setTimeout(() => dataListener('24 80\r\n'), 5);
        },
        kill() { badPtyKilled++; },
      };
    },
  };
  await assert.rejects(() => cli.checkPty(wrongSizePty, 90), /timed?\s*out|mismatch|size/i);
  assert.equal(badPtyKilled, 1, 'checkPty must kill PTY on timeout/failure');

  // 3. Backward-compatible kucode sdk doctor with isolated PATH and unset ANDROID_HOME
  const fakeSdkPathBin = path.join(tmp, 'sdk-bin');
  writeExecutable(path.join(fakeSdkPathBin, 'java'), '#!/usr/bin/env sh\nexit 0\n');
  const expectedSdkExit = process.arch === 'arm64' ? 0 : 1;
  await withEnv({ PATH: fakeSdkPathBin, ANDROID_HOME: undefined, JAVA_HOME: undefined }, async () => {
    const sdkRes = await cli.main(['sdk', 'doctor']);
    assert.equal(sdkRes.result.version, 1);
    assert.equal(sdkRes.result.architecture, process.arch);
    assert.ok(sdkRes.result.tools && sdkRes.result.tools.java);
    assert.equal(sdkRes.exit, expectedSdkExit);
  });

  // 4. Unified kucode doctor (--runtime-only, bind-mounts, system-ca, host-bridge, --network TLS CA check, Flight Recorder emission)
  const fakeOpenVscodeBin = path.join(tmp, 'openvscode/bin/openvscode-server');
  writeExecutable(fakeOpenVscodeBin, '#!/usr/bin/env sh\nexit 0\n');
  const mountA = path.join(tmp, 'mnt-a');
  const mountB = path.join(tmp, 'mnt-b');
  fs.mkdirSync(mountA, { recursive: true });
  fs.mkdirSync(mountB, { recursive: true });

  // Generate ephemeral self-signed localhost TLS cert for genuine system CA verification in --network mode
  const certKey = path.join(tmp, 'srv.key');
  const certPem = path.join(tmp, 'srv.crt');
  const otherKey = path.join(tmp, 'other.key');
  const otherPem = path.join(tmp, 'other.crt');
  await execFileCollect('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', certKey, '-out', certPem,
    '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1',
  ]);
  await execFileCollect('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-keyout', otherKey, '-out', otherPem,
    '-subj', '/CN=untrusted.example',
  ]);

  const httpsServer = https.createServer(
    { key: fs.readFileSync(certKey), cert: fs.readFileSync(certPem) },
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    }
  );
  await new Promise((resolve) => httpsServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => httpsServer.close(resolve)));
  const httpsPort = httpsServer.address().port;

  const postedEvents = [];
  const postedSpans = [];
  let hostStatusHits = 0;
  const secretDoctorToken = 'secret-doctor-token-' + '424242';
  const parentTraceId = '7bf92f3577b34da6a3ce929d0e0e4736';
  const parentSpanId = '12f067aa0ba902b7';
  const parentTp = `00-${parentTraceId}-${parentSpanId}-01`;

  await withLoopbackServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.headers['x-kucode-token'] !== secretDoctorToken) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (req.method === 'GET' && req.url === '/host-status') {
        hostStatusHits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ state: 'READY', batteryOptIgnored: true, notificationsEnabled: true }));
      } else if (req.method === 'POST' && req.url === '/event') {
        postedEvents.push({ headers: req.headers, body: JSON.parse(bodyStr), raw: bodyStr });
        res.end('ok');
      } else if (req.method === 'POST' && req.url === '/span') {
        postedSpans.push({ headers: req.headers, body: JSON.parse(bodyStr), raw: bodyStr });
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ ok: true, traceId: parentTraceId, spanId: '9999888877776666' }));
      } else {
        res.writeHead(404);
        res.end('Not found');
      }
    });
  }, async (port) => {
    await withEnv({
      KUCODE_ADMIN_PORT: String(port),
      KUCODE_ADMIN_TOKEN: secretDoctorToken,
      TRACEPARENT: parentTp,
    }, async () => {
      // 4a. Healthy --runtime-only (without --network -> network-ca is NOT RUN)
      const runtimeRes = await cli.doctor(['--runtime-only'], {
        openvscodeBin: fakeOpenVscodeBin,
        ptyModule: happyPty,
        watcherModule: happyWatcher,
        workspaceDir: wsDir,
        mountDirs: [mountA, mountB],
        caCertPath: certPem,
      });
      const runtimeReport = runtimeRes && runtimeRes.result ? runtimeRes.result : runtimeRes;
      const runtimeExit = typeof runtimeRes?.exit === 'number' ? runtimeRes.exit : (runtimeReport.ok ? 0 : 1);

      assert.equal(runtimeExit, 0);
      assert.equal(runtimeReport.version, 1);
      assert.equal(runtimeReport.ok, true);
      assert.equal(runtimeReport.architecture, process.arch);
      assert.ok(runtimeReport.timestampUtc);
      assert.equal(runtimeReport.summary.fail, 0);
      assert.ok(runtimeReport.summary.pass >= 6);
      assert.ok(Array.isArray(runtimeReport.checks));
      for (const expectedId of ['runtime-binaries', 'pty', 'watcher', 'bind-mounts', 'system-ca', 'host-bridge']) {
        const chk = runtimeReport.checks.find((c) => c.id === expectedId);
        assert.ok(chk, `Missing check '${expectedId}'`);
        assert.equal(chk.status, 'PASS', `Expected '${expectedId}' PASS, got ${JSON.stringify(chk)}`);
      }
      const netNotRun = runtimeReport.checks.find((c) => c.id === 'network-ca');
      assert.ok(netNotRun);
      assert.equal(netNotRun.status, 'NOT RUN');
      assert.match(netNotRun.detail, /--network/);
      assert.deepEqual(fs.readdirSync(mountA), [], 'bind-mounts must unlink sentinel files in mountA');
      assert.deepEqual(fs.readdirSync(mountB), [], 'bind-mounts must unlink sentinel files in mountB');
      assert.ok(hostStatusHits >= 1, 'host-bridge must query GET /host-status');
      assert.equal(JSON.stringify(runtimeReport).includes(secretDoctorToken), false, 'Doctor report must NEVER leak admin token');

      // Verify Flight Recorder event & span emitted with TRACEPARENT and zero secrets
      assert.ok(postedEvents.some((e) => e.body.source === 'kucode.doctor' && e.body.level === 'INFO'));
      const docEvent = postedEvents.find((e) => e.body.source === 'kucode.doctor');
      assert.ok(docEvent.headers.traceparent && docEvent.headers.traceparent.includes(parentTraceId));
      assert.equal(docEvent.raw.includes(secretDoctorToken), false);

      const docSpan = postedSpans.find((s) => s.body.name === 'kucode.doctor');
      assert.ok(docSpan, 'doctor must emit POST /span kucode.doctor');
      assert.equal(docSpan.body.kind, 'INTERNAL');
      assert.equal(docSpan.body.status, 'OK');
      assert.equal(typeof docSpan.body.attributes['kucode.doctor.pass_count'], 'number');
      assert.equal(typeof docSpan.body.attributes['kucode.doctor.fail_count'], 'number');
      assert.equal(typeof docSpan.body.attributes['kucode.doctor.not_run_count'], 'number');
      assert.ok(docSpan.headers.traceparent && docSpan.headers.traceparent.includes(parentTraceId));
      assert.equal(docSpan.raw.includes(secretDoctorToken), false);

      // 4b. --network trusts certPem and rejects untrusted otherPem
      const netPassRes = await cli.doctor(['--runtime-only', '--network'], {
        openvscodeBin: fakeOpenVscodeBin,
        ptyModule: happyPty,
        watcherModule: happyWatcher,
        workspaceDir: wsDir,
        mountDirs: [mountA],
        caCertPath: certPem,
        networkUrls: [`https://127.0.0.1:${httpsPort}/`],
      });
      const netPassReport = netPassRes && netPassRes.result ? netPassRes.result : netPassRes;
      assert.equal(netPassReport.checks.find((c) => c.id === 'network-ca')?.status, 'PASS');

      const netFailRes = await cli.doctor(['--runtime-only', '--network'], {
        openvscodeBin: fakeOpenVscodeBin,
        ptyModule: happyPty,
        watcherModule: happyWatcher,
        workspaceDir: wsDir,
        mountDirs: [mountA],
        caCertPath: otherPem,
        networkUrls: [`https://127.0.0.1:${httpsPort}/`],
      });
      const netFailReport = netFailRes && netFailRes.result ? netFailRes.result : netFailRes;
      assert.equal(netFailReport.checks.find((c) => c.id === 'network-ca')?.status, 'FAIL');
      assert.equal(netFailReport.ok, false);

      // 4c. CLI invocation: kucode doctor --markdown --sdk-only (cross-arch exit code + zero secret leakage)
      const mdCliRes = await execFileCollect(
        process.execPath,
        [CLI_PATH, 'doctor', '--markdown', '--sdk-only'],
        {
          cwd: tmp,
          env: buildCleanEnv({
            PATH: fakeSdkPathBin,
            ANDROID_HOME: undefined,
            JAVA_HOME: undefined,
            KUCODE_ADMIN_PORT: String(port),
            KUCODE_ADMIN_TOKEN: secretDoctorToken,
            TRACEPARENT: parentTp,
          }),
        }
      );
      assert.equal(mdCliRes.status, expectedSdkExit);
      assert.ok(
        mdCliRes.stdout.trimStart().startsWith('# KuCode Environment & Runtime Doctor'),
        `Expected Markdown heading, got:\n${mdCliRes.stdout}`
      );
      assert.match(mdCliRes.stdout, /\[(PASS|FAIL|NOT RUN)\]/);
      assert.equal(mdCliRes.stdout.includes(secretDoctorToken), false, 'CLI markdown must NEVER leak admin token');

      // 4d. CLI invocation: kucode doctor --json --runtime-only
      const jsonCliRes = await execFileCollect(
        process.execPath,
        [CLI_PATH, 'doctor', '--json', '--runtime-only'],
        {
          cwd: tmp,
          env: buildCleanEnv({
            PATH: fakeSdkPathBin,
            ANDROID_HOME: undefined,
            JAVA_HOME: undefined,
            SSL_CERT_FILE: certPem,
            KUCODE_ADMIN_PORT: String(port),
            KUCODE_ADMIN_TOKEN: secretDoctorToken,
          }),
        }
      );
      assert.equal(jsonCliRes.status, 0, jsonCliRes.stderr);
      const parsedCliJson = JSON.parse(jsonCliRes.stdout);
      assert.equal(parsedCliJson.version, 1);
      assert.equal(parsedCliJson.ok, true);
      assert.equal(parsedCliJson.checks.find((c) => c.id === 'system-ca')?.status, 'PASS');
      assert.equal(parsedCliJson.checks.find((c) => c.id === 'host-bridge')?.status, 'PASS');
    });
  });

  // 5. Missing/unreadable CA cert file via SSL_CERT_FILE & non-writable mountDir record FAIL
  const badCaPath = path.join(tmp, 'empty-ca.crt');
  fs.writeFileSync(badCaPath, 'not a certificate\n', 'utf8');
  const fileInsteadOfDir = path.join(tmp, 'not-a-dir');
  fs.writeFileSync(fileInsteadOfDir, 'file', 'utf8');
  const failRes = await cli.doctor(['--runtime-only'], {
    openvscodeBin: fakeOpenVscodeBin,
    ptyModule: happyPty,
    watcherModule: happyWatcher,
    workspaceDir: wsDir,
    mountDirs: [path.join(fileInsteadOfDir, 'impossible-child')],
    caCertPath: badCaPath,
  });
  const failReport = failRes && failRes.result ? failRes.result : failRes;
  assert.equal(failReport.ok, false);
  assert.equal(failReport.checks.find((c) => c.id === 'system-ca')?.status, 'FAIL');
  assert.equal(failReport.checks.find((c) => c.id === 'bind-mounts')?.status, 'FAIL');
});

// ---------------------------------------------------------------------------
// [AC-3] Unified kucode logs CLI (kucode-cli.cjs)
// ---------------------------------------------------------------------------
test('[AC-3] kucode-cli.cjs supports kucode logs list/show/export/otlp-flush, TRACEPARENT propagation, and offline fallback', async (t) => {
  const cli = require(CLI_PATH);
  assert.equal(typeof cli.runLogs, 'function', 'kucode-cli.cjs must export runLogs');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-oracle-ac3-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const token = 'oracle-logs-token-777';
  const tp = '00-8bf92f3577b34da6a3ce929d0e0e4736-22f067aa0ba902b7-01';
  const seenRequests = [];
  let flushFailMode = false;

  const sessionsPayload = {
    schemaVersion: 'kucode-session-v1',
    currentSessionId: '20261207-020000-aa11',
    previousAbnormalSessionId: '20261207-010000-bb22',
    sessions: [
      {
        sessionId: '20261207-020000-aa11',
        status: 'RUNNING',
        exitCategory: 'RUNNING',
        exitSummary: 'active',
        durationHuman: '1m 0s',
        errorCount: 0,
        warnCount: 0,
        startedAtUtc: '2026-12-07T02:00:00Z',
        isCurrentSession: true,
      },
      {
        sessionId: '20261207-010000-bb22',
        status: 'ENDED_ABNORMALLY',
        exitCategory: 'CRASH_JVM',
        exitSummary: 'boom',
        durationHuman: '3m 5s',
        errorCount: 1,
        warnCount: 0,
        startedAtUtc: '2026-12-07T01:00:00Z',
        isCurrentSession: false,
      },
    ],
  };

  await withLoopbackServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.headers['x-kucode-token'] !== token) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      seenRequests.push({ method: req.method, url: req.url, headers: req.headers, body: bodyStr });
      if (req.method === 'GET' && req.url === '/sessions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(sessionsPayload));
      } else if (req.method === 'GET' && req.url === '/sessions/latest?format=ai') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('# AI Report latest\n');
      } else if (req.method === 'GET' && req.url === '/sessions/prev?format=raw') {
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('# RAW Timeline prev\n');
      } else if (req.method === 'GET' && req.url === '/sessions/latest?format=json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ meta: { sessionId: '20261207-020000-aa11' }, events: [] }));
      } else if (req.method === 'GET' && req.url === '/sessions/current?format=otlp&granularity=summary-and-errors') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ resourceSpans: [{ kind: 'summary' }] }));
      } else if (req.method === 'GET' && req.url === '/sessions/current?format=otlp&granularity=full') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ resourceSpans: [{ kind: 'full' }], resourceLogs: [{}] }));
      } else if (req.method === 'POST' && req.url === '/otlp/flush') {
        if (flushFailMode) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'Session not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, enabled: true, flushed: 1, remaining: 0 }));
      } else {
        res.writeHead(404);
        res.end('Not found');
      }
    });
  }, async (port) => {
    const cliEnv = {
      ...process.env,
      KUCODE_ADMIN_PORT: String(port),
      KUCODE_ADMIN_TOKEN: token,
      TRACEPARENT: tp,
    };

    // 1. list & list --json
    const listHuman = await execFileCollect(process.execPath, [CLI_PATH, 'logs', 'list'], { cwd: tmp, env: cliEnv });
    assert.equal(listHuman.status, 0, listHuman.stderr);
    assert.match(listHuman.stdout, /20261207-020000-aa11/);
    assert.match(listHuman.stdout, /\[CURRENT\]/);

    const listJson = await execFileCollect(process.execPath, [CLI_PATH, 'logs', 'list', '--json'], { cwd: tmp, env: cliEnv });
    assert.equal(listJson.status, 0, listJson.stderr);
    assert.equal(JSON.parse(listJson.stdout).currentSessionId, '20261207-020000-aa11');

    // 2. show variants (--ai, --raw, --json, --otlp, --otlp --full)
    const showDefault = await execFileCollect(process.execPath, [CLI_PATH, 'logs'], { cwd: tmp, env: cliEnv });
    assert.equal(showDefault.status, 0, showDefault.stderr);
    assert.match(showDefault.stdout, /# AI Report latest/);

    const showRaw = await execFileCollect(process.execPath, [CLI_PATH, 'logs', 'show', 'prev', '--raw'], { cwd: tmp, env: cliEnv });
    assert.equal(showRaw.status, 0, showRaw.stderr);
    assert.match(showRaw.stdout, /# RAW Timeline prev/);

    const showOtlpSum = await execFileCollect(process.execPath, [CLI_PATH, 'logs', 'show', 'current', '--otlp'], { cwd: tmp, env: cliEnv });
    assert.equal(showOtlpSum.status, 0, showOtlpSum.stderr);
    assert.equal(JSON.parse(showOtlpSum.stdout).resourceSpans[0].kind, 'summary');

    const showOtlpFull = await execFileCollect(process.execPath, [CLI_PATH, 'logs', 'show', 'current', '--otlp', '--full'], { cwd: tmp, env: cliEnv });
    assert.equal(showOtlpFull.status, 0, showOtlpFull.stderr);
    assert.equal(JSON.parse(showOtlpFull.stdout).resourceSpans[0].kind, 'full');

    // 3. export default filenames (.md, .log, .json, -otlp.json) & explicit outputPath
    const exportCwd = path.join(tmp, 'exports');
    fs.mkdirSync(exportCwd, { recursive: true });
    for (const [args, expectedFile] of [
      [['logs', 'export', 'latest', '--ai'], 'kucode-session-latest.md'],
      [['logs', 'export', 'prev', '--raw'], 'kucode-session-prev.log'],
      [['logs', 'export', 'latest', '--json'], 'kucode-session-latest.json'],
      [['logs', 'export', 'current', '--otlp'], 'kucode-session-current-otlp.json'],
    ]) {
      const expRes = await execFileCollect(process.execPath, [CLI_PATH, ...args], { cwd: exportCwd, env: cliEnv });
      assert.equal(expRes.status, 0, `${args.join(' ')} failed: ${expRes.stderr}`);
      assert.equal(fs.existsSync(path.join(exportCwd, expectedFile)), true, `Expected default file ${expectedFile}`);
    }

    const explicitPath = path.join(tmp, 'explicit-out.json');
    const expExplicit = await execFileCollect(
      process.execPath,
      [CLI_PATH, 'logs', 'export', 'current', explicitPath, '--otlp'],
      { cwd: exportCwd, env: cliEnv }
    );
    assert.equal(expExplicit.status, 0, expExplicit.stderr);
    assert.equal(JSON.parse(fs.readFileSync(explicitPath, 'utf8')).resourceSpans[0].kind, 'summary');

    // 4. otlp-flush success & HTTP >= 400 non-zero exit
    const flushOk = await execFileCollect(process.execPath, [CLI_PATH, 'logs', 'otlp-flush', 'current'], { cwd: tmp, env: cliEnv });
    assert.equal(flushOk.status, 0, flushOk.stderr);
    assert.equal(JSON.parse(flushOk.stdout).flushed, 1);

    const flushReq = seenRequests.filter((r) => r.method === 'POST' && r.url === '/otlp/flush').at(-1);
    assert.ok(flushReq);
    assert.equal(JSON.parse(flushReq.body).selector, 'current');

    flushFailMode = true;
    const flushErr = await execFileCollect(process.execPath, [CLI_PATH, 'logs', 'otlp-flush', 'missing-id'], { cwd: tmp, env: cliEnv });
    assert.notEqual(flushErr.status, 0, 'otlp-flush must exit non-zero on HTTP >= 400');

    // Verify TRACEPARENT propagation on every request
    for (const r of seenRequests) {
      assert.equal(r.headers.traceparent, tp, `Expected traceparent header on ${r.method} ${r.url}`);
    }
  });

  // 5. Offline fallback to latest-ai-report.md when host bridge is unavailable
  const offlineFile = path.join(tmp, 'latest-ai-report.md');
  fs.writeFileSync(offlineFile, '# Offline Fallback AI Report\n', 'utf8');
  await withEnv({ KUCODE_ADMIN_PORT: undefined, KUCODE_ADMIN_TOKEN: undefined }, async () => {
    const offlineRes = await cli.runLogs(['show', 'latest', '--ai'], { offlineFallbackPath: offlineFile });
    const outText = typeof offlineRes === 'string'
      ? offlineRes
      : (offlineRes?.output ?? offlineRes?.text ?? String(offlineRes?.result ?? ''));
    assert.match(outText, /Offline Fallback AI Report/);
    await assert.rejects(() => cli.runLogs(['show', 'prev', '--ai'], { offlineFallbackPath: offlineFile }));
  });
});

// ---------------------------------------------------------------------------
// [AC-4] VS Code Extensions (kucode-tools & kucode-android)
// ---------------------------------------------------------------------------
test('[AC-4] kucode-tools replaces runDiagnostics/openLogs with kucode.runDoctor, preserves trust/ACP scope, and kucode-android invokes kucode logs list with zero cross-module imports', async (t) => {
  // 1. Cross-module boundary isolation
  for (const f of fs.readdirSync(TOOLS_DIR).filter((n) => n.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(TOOLS_DIR, f), 'utf8');
    assert.equal(/kucode-android/.test(src), false, `kucode-tools/${f} must not reference kucode-android`);
  }
  for (const f of fs.readdirSync(ANDROID_EXT_DIR).filter((n) => n.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(ANDROID_EXT_DIR, f), 'utf8');
    assert.equal(/kucode-tools/.test(src), false, `kucode-android/${f} must not reference kucode-tools`);
  }

  // 2. kucode-tools/package.json manifest checks
  const pkg = JSON.parse(fs.readFileSync(path.join(TOOLS_DIR, 'package.json'), 'utf8'));
  const cmdIds = new Set((pkg.contributes?.commands || []).map((c) => c.command));
  assert.equal(cmdIds.has('kucode.runDiagnostics'), false, 'kucode.runDiagnostics must be removed from package.json');
  assert.equal(cmdIds.has('kucode.openLogs'), false, 'kucode.openLogs must be removed from package.json');
  assert.equal(cmdIds.has('kucode.openSessionLogs'), true, 'kucode.openSessionLogs must be preserved');

  const doctorCmd = (pkg.contributes?.commands || []).find((c) => c.command === 'kucode.runDoctor');
  assert.ok(doctorCmd, 'package.json must register kucode.runDoctor');
  assert.equal(doctorCmd.title, 'KuCode: 環境 & 実機チェック (kucode doctor) を実行');
  assert.equal(doctorCmd.category, 'KuCode');

  for (const [menuName, entries] of Object.entries(pkg.contributes?.menus || {})) {
    for (const item of entries || []) {
      assert.notEqual(item.command, 'kucode.runDiagnostics', `${menuName} must not reference kucode.runDiagnostics`);
      assert.notEqual(item.command, 'kucode.openLogs', `${menuName} must not reference kucode.openLogs`);
    }
  }

  assert.equal(pkg.capabilities?.untrustedWorkspaces?.supported, 'limited');
  const props = pkg.contributes?.configuration?.properties || {};
  for (const key of ['kucode.acp.defaultAgent', 'kucode.acp.permissionMode', 'kucode.acp.agents', 'kucode.acp.promptIdleTimeoutMs']) {
    assert.equal(props[key]?.scope, 'application', `${key} must remain scope=application`);
    assert.equal(props[key]?.restricted, true, `${key} must remain restricted=true`);
  }

  // 3. Execute kucode-tools/extension.js kucode.runDoctor with loopback /copy and mocked child_process
  const secretToken = 'tools-doctor-secret-999';
  const copiedBodies = [];
  await withLoopbackServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-kucode-token'] !== secretToken) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      if (req.method === 'POST' && req.url === '/copy') {
        copiedBodies.push(Buffer.concat(chunks).toString('utf8'));
        res.end('ok');
      } else if (req.method === 'POST' && (req.url === '/event' || req.url === '/span')) {
        res.end(req.url === '/span' ? JSON.stringify({ ok: true }) : 'ok');
      } else {
        res.writeHead(404);
        res.end('Not found');
      }
    });
  }, async (port) => {
    await withEnv({ KUCODE_ADMIN_PORT: String(port), KUCODE_ADMIN_TOKEN: secretToken }, async () => {
      const commands = new Map();
      const openedDocs = [];
      const infoMessages = [];
      const errorMessages = [];
      const treeProviders = new Map();
      const execCalls = [];
      const reportBody = '# KuCode Environment & Runtime Doctor\n- [PASS] runtime-binaries\n';
      let mockExecFailure = null;

      const mockExecFile = (bin, args, opts, cb) => {
        let options = opts;
        let callback = cb;
        if (typeof options === 'function') {
          callback = options;
          options = {};
        }
        execCalls.push({ bin, args, opts: options || {} });
        if (mockExecFailure) {
          if (callback) callback(mockExecFailure.err, mockExecFailure.stdout || '', mockExecFailure.stderr || '');
          return;
        }
        if (callback) callback(null, reportBody, '');
      };
      mockExecFile[util.promisify.custom] = async (bin, args, opts) => {
        execCalls.push({ bin, args, opts: opts || {} });
        if (mockExecFailure) {
          const err = Object.assign(new Error(mockExecFailure.err.message), mockExecFailure.err, {
            stdout: mockExecFailure.stdout || '',
            stderr: mockExecFailure.stderr || '',
          });
          throw err;
        }
        return { stdout: reportBody, stderr: '' };
      };

      const mockVscode = {
        StatusBarAlignment: { Left: 1, Right: 2 },
        ProgressLocation: { Notification: 15 },
        ConfigurationTarget: { Global: 1 },
        TreeItemCollapsibleState: { None: 0 },
        EndOfLine: { LF: 1, CRLF: 2 },
        TreeItem: class TreeItem { constructor(label, state) { this.label = label; this.collapsibleState = state; } },
        ThemeIcon: class ThemeIcon { constructor(id) { this.id = id; } },
        ThemeColor: class ThemeColor { constructor(id) { this.id = id; } },
        commands: {
          registerCommand(id, fn) { commands.set(id, fn); return { dispose() {} }; },
          async executeCommand() {},
        },
        window: {
          registerTreeDataProvider(id, p) { treeProviders.set(id, p); return { dispose() {} }; },
          registerWebviewViewProvider() { return { dispose() {} }; },
          createStatusBarItem() { return { show() {}, hide() {}, dispose() {} }; },
          setStatusBarMessage() { return { dispose() {} }; },
          async withProgress(_opts, task) { return await task(); },
          async showTextDocument(doc) { openedDocs.push(doc); },
          async showQuickPick() { return undefined; },
          showInformationMessage(m) { infoMessages.push(m); },
          showErrorMessage(m) { errorMessages.push(m); },
        },
        workspace: {
          workspaceFolders: [],
          textDocuments: [],
          async openTextDocument(opts) { return opts; },
          getConfiguration() { return { get() { return undefined; }, inspect() { return {}; }, async update() {} }; },
          registerTextDocumentContentProvider() { return { dispose() {} }; },
        },
        env: { clipboard: { async writeText() {} } },
      };

      const toolsExtPath = path.join(TOOLS_DIR, 'extension.js');
      delete require.cache[toolsExtPath];
      delete require.cache[path.join(TOOLS_DIR, 'acp-webview.js')];
      delete require.cache[path.join(TOOLS_DIR, 'acp-client.js')];

      const realCp = require('node:child_process');
      const origLoad = Module._load;
      Module._load = function (req, parent, isMain) {
        if (req === 'vscode') return mockVscode;
        if (req === 'child_process' || req === 'node:child_process') {
          return { ...realCp, execFile: mockExecFile };
        }
        return origLoad.call(this, req, parent, isMain);
      };
      let ext;
      try {
        ext = require(toolsExtPath);
      } finally {
        Module._load = origLoad;
      }

      ext.activate({ subscriptions: [] });
      t.after(async () => { await ext.deactivate(); });

      assert.equal(commands.has('kucode.runDiagnostics'), false);
      assert.equal(commands.has('kucode.openLogs'), false);
      assert.equal(commands.has('kucode.runDoctor'), true);
      assert.equal(commands.has('kucode.openSessionLogs'), true);

      const menuEntries = treeProviders.get('kucode.menuView').getChildren();
      assert.equal(menuEntries.some((e) => e.command === 'kucode.runDiagnostics'), false);
      assert.equal(menuEntries.some((e) => e.command === 'kucode.openLogs'), false);
      assert.equal(menuEntries.some((e) => e.command === 'kucode.runDoctor'), true);
      assert.equal(menuEntries.some((e) => e.command === 'kucode.openSessionLogs'), true);

      await commands.get('kucode.runDoctor')();
      assert.equal(execCalls.length, 1);
      assert.equal(execCalls[0].bin, '/usr/local/bin/kucode');
      assert.deepEqual(execCalls[0].args, ['doctor', '--markdown']);
      assert.ok(execCalls[0].opts.timeout > 0 && execCalls[0].opts.timeout <= 30000);
      assert.ok(execCalls[0].opts.maxBuffer >= 512 * 1024);

      assert.equal(openedDocs.length, 1);
      assert.equal(openedDocs[0].language, 'markdown');
      assert.match(openedDocs[0].content, /KuCode Environment & Runtime Doctor/);
      assert.equal(copiedBodies.length, 1);
      assert.equal(copiedBodies[0], reportBody);

      // Failure path when kucode binary fails cleanly without leaking token
      mockExecFailure = { err: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }), stdout: '', stderr: 'not found' };
      await commands.get('kucode.runDoctor')();
      assert.ok(errorMessages.length >= 1, 'Expected error message when kucode doctor fails');
      assert.equal(JSON.stringify({ openedDocs, infoMessages, errorMessages }).includes(secretToken), false);
    });
  });

  // 4. kucode-android/extension.js kucodeAndroid.diagnostics calls /usr/local/bin/kucode logs list
  const androidCalls = [];
  const androidCommands = new Map();
  const androidOutputs = [];
  const mockAndroidExecFile = (bin, args, opts, cb) => {
    let callback = cb;
    if (typeof opts === 'function') callback = opts;
    androidCalls.push({ bin, args });
    if (callback) callback(null, '20261207-010000-aa11 [CURRENT]\n', '');
  };
  mockAndroidExecFile[util.promisify.custom] = async (bin, args) => {
    androidCalls.push({ bin, args });
    return { stdout: '20261207-010000-aa11 [CURRENT]\n', stderr: '' };
  };

  const mockAndroidVscode = {
    ProgressLocation: { Notification: 15 },
    Task: class Task {},
    ProcessExecution: class ProcessExecution {},
    workspace: {
      isTrusted: true,
      workspaceFolders: [],
      onDidChangeWorkspaceFolders() { return { dispose() {} }; },
      onDidGrantWorkspaceTrust() { return { dispose() {} }; },
      createFileSystemWatcher() { return { onDidCreate() { return { dispose() {} }; }, onDidDelete() { return { dispose() {} }; }, dispose() {} }; },
    },
    tasks: { registerTaskProvider() { return { dispose() {} }; } },
    commands: {
      executeCommand() {},
      registerCommand(id, fn) { androidCommands.set(id, fn); return { dispose() {} }; },
    },
    window: {
      createOutputChannel() { return { appendLine(l) { androidOutputs.push(l); }, show() {}, dispose() {} }; },
      showErrorMessage() {},
      showInformationMessage() {},
      withProgress(_opts, fn) { return fn({ report() {} }, { isCancellationRequested: false }); },
    },
  };

  const androidExtPath = path.join(ANDROID_EXT_DIR, 'extension.js');
  delete require.cache[androidExtPath];
  const realCp = require('node:child_process');
  const origLoad = Module._load;
  Module._load = function (req, parent, isMain) {
    if (req === 'vscode') return mockAndroidVscode;
    if (req === 'child_process' || req === 'node:child_process') {
      return { ...realCp, execFile: mockAndroidExecFile };
    }
    return origLoad.call(this, req, parent, isMain);
  };
  let androidExt;
  try {
    androidExt = require(androidExtPath);
  } finally {
    Module._load = origLoad;
  }

  androidExt.activate({ subscriptions: [] });
  assert.ok(androidCommands.has('kucodeAndroid.diagnostics'));
  await androidCommands.get('kucodeAndroid.diagnostics')();
  assert.equal(androidCalls.length, 1);
  assert.equal(androidCalls[0].bin, '/usr/local/bin/kucode');
  assert.deepEqual(androidCalls[0].args, ['logs', 'list']);
  assert.equal(fs.readFileSync(androidExtPath, 'utf8').includes('kucode-logs'), false);
});

// ---------------------------------------------------------------------------
// [AC-5] Unified Real-Device Verification Harness (aura-real-device-verify.sh)
// ---------------------------------------------------------------------------
test('[AC-5] legacy verify scripts are deleted and aura-real-device-verify.sh embeds --phase languages, --phase arm64-probe (opt-in only), and updated --phase observability', async (t) => {
  for (const deletedRel of [
    'scripts/aura-self-host-e2e.sh',
    'scripts/probe-android-arm64.sh',
    'scripts/aura-language-smoke.sh',
  ]) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, deletedRel)), false, `${deletedRel} must be deleted`);
  }

  const syntaxRes = await execFileCollect('bash', ['-n', VERIFY_SCRIPT_PATH], { cwd: REPO_ROOT });
  assert.equal(syntaxRes.status, 0, syntaxRes.stderr);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-oracle-ac5-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1a. --phase languages with missing python3-venv/ensurepip -> python NOT RUN in results.tsv
  const binNoVenv = path.join(tmp, 'bin-novenv');
  createIsolatedPosixBin(binNoVenv, {
    uname: '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "aarch64"; else echo "Linux 6.1 aarch64"; fi\n',
    git: '#!/usr/bin/env bash\necho "deadbeef"\n',
    python3: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "Python 3.11.2"; exit 0; fi
if [[ "$1" == "-c" && "$2" == *"ensurepip"* ]]; then echo "No module named ensurepip" >&2; exit 1; fi
exit 1
`,
  });
  fs.symlinkSync(process.execPath, path.join(binNoVenv, 'node'));

  const outLang = path.join(tmp, 'out-lang');
  await execFileCollect('bash', [VERIFY_SCRIPT_PATH, '--phase', 'languages', '--out', outLang], {
    cwd: REPO_ROOT,
    env: { HOME: tmp, PATH: binNoVenv },
  });
  const langTsv = fs.readFileSync(path.join(outLang, 'languages', 'results.tsv'), 'utf8');
  assert.match(langTsv, /^python\tNOT RUN\t0$/m, `Expected python NOT RUN in results.tsv:\n${langTsv}`);
  assert.equal(fs.existsSync(path.join(outLang, 'languages', 'environment.txt')), true);
  assert.match(fs.readFileSync(path.join(outLang, 'languages', 'python.log'), 'utf8'), /python3-venv|ensurepip/i);

  // 1b. --phase languages with working venv/ensurepip -> python PASS in results.tsv
  const binWithVenv = path.join(tmp, 'bin-withvenv');
  createIsolatedPosixBin(binWithVenv, {
    uname: '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "aarch64"; else echo "Linux 6.1 aarch64"; fi\n',
    git: '#!/usr/bin/env bash\necho "deadbeef"\n',
    python3: `#!/usr/bin/env bash
if [[ "$1" == "--version" ]]; then echo "Python 3.11.2"; exit 0; fi
if [[ "$1" == "-c" && "$2" == *"ensurepip"* ]]; then exit 0; fi
if [[ "$1" == "-m" && "$2" == "venv" ]]; then
  mkdir -p "$3/bin"
  printf '#!/usr/bin/env bash\nexit 0\n' > "$3/bin/python"
  chmod +x "$3/bin/python"
  exit 0
fi
exit 0
`,
  });
  fs.symlinkSync(process.execPath, path.join(binWithVenv, 'node'));

  const outLangPass = path.join(tmp, 'out-lang-pass');
  await execFileCollect('bash', [VERIFY_SCRIPT_PATH, '--phase', 'languages', '--out', outLangPass], {
    cwd: REPO_ROOT,
    env: { HOME: tmp, PATH: binWithVenv },
  });
  const langPassTsv = fs.readFileSync(path.join(outLangPass, 'languages', 'results.tsv'), 'utf8');
  assert.match(langPassTsv, /^python\tPASS\t\d+$/m, `Expected python PASS in results.tsv:\n${langPassTsv}`);

  // 2. --phase arm64-probe is excluded from default --phase all, and gracefully records NOT RUN / exits 2 on non-ARM64
  const verifySrc = fs.readFileSync(VERIFY_SCRIPT_PATH, 'utf8');
  const stubRepo = path.join(tmp, 'stub-repo-all');
  fs.mkdirSync(path.join(stubRepo, 'scripts/guards'), { recursive: true });
  fs.mkdirSync(path.join(stubRepo, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(stubRepo, 'android'), { recursive: true });
  fs.copyFileSync(VERIFY_SCRIPT_PATH, path.join(stubRepo, 'scripts/aura-real-device-verify.sh'));
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts/aura-verify-report.mjs'), path.join(stubRepo, 'scripts/aura-verify-report.mjs'));
  fs.chmodSync(path.join(stubRepo, 'scripts/aura-real-device-verify.sh'), 0o755);
  fs.writeFileSync(path.join(stubRepo, 'runtime-assets.lock.json'), '{}\n');
  fs.writeFileSync(path.join(stubRepo, 'scripts/runtime-assets.py'), 'import sys\nsys.exit(0)\n');
  fs.writeFileSync(path.join(stubRepo, 'tests/test_runtime_assets.py'), 'import unittest\nclass S(unittest.TestCase):\n    def test_ok(self): pass\n');
  fs.writeFileSync(path.join(stubRepo, 'scripts/guards/run-all-guards.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(stubRepo, 'scripts/guards/run-oracle-tests.mjs'), 'process.exit(0);\n');
  fs.writeFileSync(path.join(stubRepo, 'tests/stub.test.cjs'), "const test = require('node:test'); test('s', () => {});\n");
  writeExecutable(path.join(stubRepo, 'android/gradlew'), '#!/usr/bin/env bash\nexit 0\n');

  const binAllStub = path.join(tmp, 'bin-all-stub');
  createIsolatedPosixBin(binAllStub, {
    uname: '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "aarch64"; else echo "Linux 6.1 aarch64"; fi\n',
    git: '#!/usr/bin/env bash\necho "deadbeef"\n',
    python3: '#!/usr/bin/env bash\nexit 0\n',
    kucode: `#!/usr/bin/env bash
if [[ "$1" == "sdk" && "$2" == "doctor" ]]; then echo '{"version":1,"architecture":"arm64","javaHome":"/usr/lib/jvm/default","platforms":["android-36"],"tools":{},"buildTools":{}}'; exit 0; fi
if [[ "$1" == "android" && "$2" == "capabilities" ]]; then echo '{"version":1,"canInstall":false,"installMode":"files_app","notifications":true,"packageName":"dev.koduki.kucode"}'; exit 0; fi
if [[ "$1" == "logs" && "$2" == "list" ]]; then echo '{"sessions":[]}'; exit 0; fi
if [[ "$1" == "logs" && "$2" == "show" ]]; then echo '# AI'; exit 0; fi
if [[ "$1" == "doctor" ]]; then echo '{"version":1,"ok":true,"summary":{"pass":1,"fail":0,"notRun":0},"checks":[]}'; exit 0; fi
exit 0
`,
  });
  fs.symlinkSync(process.execPath, path.join(binAllStub, 'node'));

  const outDefaultAll = path.join(tmp, 'out-default-all');
  await execFileCollect('bash', [path.join(stubRepo, 'scripts/aura-real-device-verify.sh'), '--skip-gradle', '--out', outDefaultAll], {
    cwd: stubRepo,
    env: { HOME: tmp, PATH: binAllStub },
  });
  const defaultAllReport = JSON.parse(fs.readFileSync(path.join(outDefaultAll, 'results.json'), 'utf8'));
  assert.equal(
    (defaultAllReport.checks || []).some((c) => c.id === 'arm64-probe' || c.phase === 'arm64-probe'),
    false,
    'Default --phase all MUST exclude arm64-probe'
  );
  assert.equal(fs.existsSync(path.join(outDefaultAll, 'arm64-probe')), false);

  const binX64 = path.join(tmp, 'bin-x64');
  createIsolatedPosixBin(binX64, {
    uname: '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "x86_64"; else echo "Linux 6.1 x86_64"; fi\n',
    git: '#!/usr/bin/env bash\necho "deadbeef"\n',
  });
  fs.symlinkSync(process.execPath, path.join(binX64, 'node'));

  const outArm64 = path.join(tmp, 'out-arm64-x64');
  const arm64Res = await execFileCollect('bash', [VERIFY_SCRIPT_PATH, '--phase', 'arm64-probe', '--out', outArm64], {
    cwd: REPO_ROOT,
    env: { HOME: tmp, PATH: binX64 },
  });
  assert.equal(arm64Res.status, 2, `Expected exit 2 on non-ARM64 arm64-probe, got ${arm64Res.status}: ${arm64Res.stderr}`);
  const arm64Report = JSON.parse(fs.readFileSync(path.join(outArm64, 'results.json'), 'utf8'));
  assert.equal(arm64Report.counts.pass, 0);
  assert.ok(arm64Report.counts.notRun >= 1);

  // 3. --phase observability invokes kucode logs & kucode doctor --json (not kucode-logs)
  const kucodeCallLog = path.join(tmp, 'kucode-obs.log');
  const binObs = path.join(tmp, 'bin-obs');
  createIsolatedPosixBin(binObs, {
    uname: '#!/usr/bin/env bash\nif [[ "${1:-}" == "-m" ]]; then echo "aarch64"; else echo "Linux 6.1 aarch64"; fi\n',
    git: '#!/usr/bin/env bash\necho "deadbeef"\n',
    kucode: `#!/usr/bin/env bash
echo "$*" >> "${kucodeCallLog}"
if [[ "$1" == "logs" && "$2" == "list" ]]; then
  echo '{"schemaVersion":"kucode-session-v1","sessions":[{"sessionId":"20261207-010000-aa11"}]}'
  exit 0
fi
if [[ "$1" == "logs" && "$2" == "show" ]]; then
  echo '# KuCode AI Session Report'
  exit 0
fi
if [[ "$1" == "doctor" ]]; then
  echo '{"version":1,"ok":true,"architecture":"arm64","summary":{"pass":1,"fail":0,"notRun":0},"checks":[]}'
  exit 0
fi
exit 1
`,
  });
  fs.symlinkSync(process.execPath, path.join(binObs, 'node'));

  const outObs = path.join(tmp, 'out-obs');
  const obsRes = await execFileCollect('bash', [VERIFY_SCRIPT_PATH, '--phase', 'observability', '--out', outObs], {
    cwd: REPO_ROOT,
    env: { HOME: tmp, PATH: binObs },
  });
  assert.equal(obsRes.status, 0, obsRes.stderr);
  const obsCalls = fs.readFileSync(kucodeCallLog, 'utf8');
  assert.match(obsCalls, /^logs list --json$/m);
  assert.match(obsCalls, /^logs show latest --ai --summary$/m);
  assert.match(obsCalls, /^doctor --json$/m);
  assert.equal(fs.existsSync(path.join(outObs, 'logs', 'kucode-doctor.json')), true, 'Expected $OUT_DIR/logs/kucode-doctor.json');
  assert.equal(verifySrc.includes('kucode-logs'), false, 'aura-real-device-verify.sh must not invoke kucode-logs');
});

// ---------------------------------------------------------------------------
// [AC-6] Self-Contained scripts/otlp-triage.mjs, CI, ship.config.json & Karakuri v0.2.1 Sync
// ---------------------------------------------------------------------------
test('[AC-6] analyze-flight-recorder.mjs is removed, scripts/otlp-triage.mjs is self-contained, and CI/ship.config.json/overlays/lockfile are synchronized', async (t) => {
  const legacyAnalyzerPath = path.join(REPO_ROOT, '.agents/skills/ship/scripts/analyze-flight-recorder.mjs');
  assert.equal(fs.existsSync(legacyAnalyzerPath), false, 'analyze-flight-recorder.mjs must be deleted');
  assert.equal(fs.existsSync(TRIAGE_SCRIPT_PATH), true, 'scripts/otlp-triage.mjs must exist');

  const triageSrc = fs.readFileSync(TRIAGE_SCRIPT_PATH, 'utf8');
  assert.equal(/\.agents\/skills\/ship\//.test(triageSrc), false, 'scripts/otlp-triage.mjs must be self-contained without importing .agents/skills/ship/');

  const triageMod = await import(pathToFileURL(TRIAGE_SCRIPT_PATH).href);
  for (const fnName of [
    'analyzeSessionDir',
    'parseKuCodeAiMarkdownBundle',
    'analyzeDiagnosticBundleFile',
    'parseOtlpJsonBundle',
    'filterOtlpSummaries',
    'fetchOtlpJsonFromUrl',
    'runCli',
  ]) {
    assert.equal(typeof triageMod[fnName], 'function', `scripts/otlp-triage.mjs must export ${fnName}`);
  }

  // Exercise session dir + OTLP parsing + file:// rejection
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kucode-oracle-ac6-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sessDir = path.join(tmp, '20261207-030000-cafe');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'meta.json'), JSON.stringify({
    schemaVersion: 'kucode-session-v1',
    sessionId: '20261207-030000-cafe',
    status: 'ENDED_ABNORMALLY',
    exitCategory: 'CRASH_JVM',
    exitSummary: 'Synthetic error',
    startedAtMs: 1760000000000,
    updatedAtMs: 1760000005000,
    endedAtMs: 1760000005000,
    totalEvents: 2,
    errorCount: 1,
    warnCount: 0,
  }));
  fs.writeFileSync(path.join(sessDir, 'events.alerts.jsonl'), JSON.stringify({
    seq: 2,
    tsMs: 1760000001000,
    offsetMs: 1000,
    level: 'ERROR',
    source: 'boot',
    msg: 'Synthetic crash alert',
  }) + '\n');
  fs.writeFileSync(path.join(sessDir, 'spans.jsonl'), JSON.stringify({
    traceId: '11111111111111111111111111111111',
    spanId: '2222222222222222',
    name: 'kucode.doctor',
    kind: 'INTERNAL',
    startMs: 1760000001000,
    endMs: 1760000001500,
    status: 'ERROR',
    statusMessage: 'probe failed',
  }) + '\n');
  const sessSummary = triageMod.analyzeSessionDir(sessDir);
  assert.equal(sessSummary.untrustedData, true);
  assert.equal(sessSummary.readOnly, true);
  assert.equal(sessSummary.abnormal, true);
  await assert.rejects(() => triageMod.fetchOtlpJsonFromUrl('file:///etc/passwd'));

  // Config, CI, Rules, Skill, Overlay, Agent & Lockfile alignment
  const shipCfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.agents/ship.config.json'), 'utf8'));
  assert.equal(shipCfg.diagnostics?.analyzerScript, 'scripts/otlp-triage.mjs');
  const syntaxJoined = (shipCfg.verification?.syntax || []).join('\n');
  assert.equal(syntaxJoined.includes('runtime-probes.cjs'), false);

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  for (const deletedRef of [
    'runtime-probes.cjs',
    'tests/runtime-probes.test.cjs',
    'probe-android-arm64.sh',
    'aura-language-smoke.sh',
    'aura-self-host-e2e.sh',
    'analyze-flight-recorder.mjs',
  ]) {
    assert.equal(ciYml.includes(deletedRef), false, `.github/workflows/ci.yml must not reference deleted ${deletedRef}`);
  }
  assert.match(ciYml, /scripts\/aura-real-device-verify\.sh/);
  assert.match(ciYml, /scripts\/otlp-triage\.mjs/);

  const overlayPath = path.join(REPO_ROOT, '.agents/agent-overlays/ship-recon.md');
  const agentPath = path.join(REPO_ROOT, '.agents/agents/ship-recon.md');
  const lockPath = path.join(REPO_ROOT, '.agents/karakuri.lock.json');
  const overlaySrc = fs.readFileSync(overlayPath, 'utf8');
  const agentSrc = fs.readFileSync(agentPath, 'utf8');
  const lockData = JSON.parse(fs.readFileSync(lockPath, 'utf8'));

  assert.match(overlaySrc, /node\s+scripts\/otlp-triage\.mjs/);
  assert.equal(overlaySrc.includes('analyze-flight-recorder.mjs'), false);
  const delim = '\n\n<!-- karakuri-agent-overlay: .agents/agent-overlays/ship-recon.md -->\n\n';
  const parts = agentSrc.split(delim);
  assert.equal(parts.length, 2, 'ship-recon.md must match Karakuri v0.2.1 overlay delimiter');
  assert.equal(parts[1], `${overlaySrc.trim()}\n`, 'ship-recon.md overlay body must match ship-recon overlay');

  assert.equal(lockData.version, '0.2.1');
  assert.equal(lockData.sourceRef, 'v0.2.1');
  const lockMeta = lockData.files['.agents/agents/ship-recon.md'];
  assert.ok(lockMeta);
  assert.equal(sha256File(agentPath), lockMeta.sha256);
  assert.equal(sha256File(overlayPath), lockMeta.overlaySha256);

  const ruleDoc = fs.readFileSync(path.join(REPO_ROOT, '.agents/rules/runtime-assets-and-ci.md'), 'utf8');
  const skillDoc = fs.readFileSync(path.join(REPO_ROOT, '.agents/skills/aura-device-verify/SKILL.md'), 'utf8');
  assert.match(ruleDoc, /scripts\/otlp-triage\.mjs/);
  assert.equal(ruleDoc.includes('analyze-flight-recorder.mjs'), false);
  assert.match(skillDoc, /kucode\s+doctor/);
  assert.match(skillDoc, /kucode\s+logs/);
  assert.equal(skillDoc.includes('kucode-logs'), false);
});

// ---------------------------------------------------------------------------
// [AC-7] ADR-0014, Normative Docs & >= 0.12.0 (versionCode >= 20) Dynamic Parity
// ---------------------------------------------------------------------------
test('[AC-7] ADR-0014, AGENTS.md, aura-self-host-acceptance.md, and all 6 version targets (>= 0.12.0, versionCode >= 20) maintain dynamic cross-file parity', () => {
  const adr14Path = path.join(REPO_ROOT, 'docs/adr/0014-unified-observability-cli-and-verify-harness.md');
  assert.equal(fs.existsSync(adr14Path), true, 'ADR-0014 must exist');
  const adr14 = fs.readFileSync(adr14Path, 'utf8');
  assert.match(adr14, /Accepted/i);

  const adrReadme = fs.readFileSync(path.join(REPO_ROOT, 'docs/adr/README.md'), 'utf8');
  assert.match(adrReadme, /0014-unified-observability-cli-and-verify-harness\.md/);

  const agentsMd = fs.readFileSync(path.join(REPO_ROOT, 'AGENTS.md'), 'utf8');
  const agentLines = agentsMd.replace(/\n$/, '').split('\n');
  assert.ok(agentLines.length <= 90, `AGENTS.md must stay <= 90 lines (got ${agentLines.length})`);
  assert.equal(agentsMd.includes('runtime-probes.cjs'), false, 'AGENTS.md must not reference deleted runtime-probes.cjs');

  const acceptanceDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs/aura-self-host-acceptance.md'), 'utf8');
  assert.match(acceptanceDoc, /\*\*Status:\s*NOT RUN on XREAL AURA\.\*\*/);
  const manualGatesMatch = acceptanceDoc.match(/## Manual gates\s+([\s\S]*?)(?:\n## |\n$|$)/);
  assert.ok(manualGatesMatch);
  const rows = manualGatesMatch[1]
    .split('\n')
    .filter((l) => l.trim().startsWith('|') && !/^\|\s*Gate\s*\|/.test(l) && !/^\|\s*---/.test(l));
  assert.ok(rows.length >= 10);
  for (const row of rows) {
    assert.match(row, /\|\s*NOT RUN\s*\|\s*$/, `Manual gate must remain NOT RUN: ${row}`);
    assert.equal(/\|\s*PASS\s*\|/i.test(row), false);
  }

  const probeDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs/android-arm64-probe.md'), 'utf8');
  assert.match(probeDoc, /aura-real-device-verify\.sh\s+--phase\s+arm64-probe/);

  // Dynamic lower-bound & cross-file parity across all 6 production targets
  const buildGradle = fs.readFileSync(path.join(REPO_ROOT, 'android/app/build.gradle.kts'), 'utf8');
  const vcMatch = buildGradle.match(/\bversionCode\s*=\s*(\d+)\b/);
  assert.ok(vcMatch, 'build.gradle.kts must define integer versionCode');
  const versionCode = Number(vcMatch[1]);
  assert.ok(versionCode >= 20, `build.gradle.kts versionCode must be >= 20, got ${versionCode}`);

  const vnMatch = buildGradle.match(/\bversionName\s*=\s*"(\d+)\.(\d+)\.(\d+)"/);
  assert.ok(vnMatch, 'build.gradle.kts must define semver versionName');
  const parsedSemver = [Number(vnMatch[1]), Number(vnMatch[2]), Number(vnMatch[3])];
  const versionName = parsedSemver.join('.');
  assert.ok(
    compareSemver(parsedSemver, [0, 12, 0]) >= 0,
    `build.gradle.kts versionName must be >= 0.12.0, got ${versionName}`
  );

  const escapedVersion = versionName.replace(/\./g, '\\.');

  const posixKt = fs.readFileSync(path.join(REPO_ROOT, 'android/app/src/main/java/dev/koduki/kucode/PosixRuntimeConfig.kt'), 'utf8');
  assert.match(
    posixKt,
    new RegExp(`const val RUNTIME_VERSION\\s*=\\s*"${escapedVersion}-debian12-openvscode-[^"]+"`),
    `PosixRuntimeConfig.RUNTIME_VERSION must start with "${versionName}-debian12-openvscode-"`
  );

  const toolsPkg = JSON.parse(fs.readFileSync(path.join(TOOLS_DIR, 'package.json'), 'utf8'));
  assert.equal(toolsPkg.version, versionName, `kucode-tools/package.json version must match ${versionName}`);

  const extensionJs = fs.readFileSync(path.join(TOOLS_DIR, 'extension.js'), 'utf8');
  assert.match(
    extensionJs,
    new RegExp(`EXTENSION_VERSION\\s*=\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/extension.js must define EXTENSION_VERSION = '${versionName}'`
  );
  assert.match(
    extensionJs,
    new RegExp(`extensionVersion\\s*:\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/extension.js must pass extensionVersion: '${versionName}'`
  );

  const acpWebviewJs = fs.readFileSync(path.join(TOOLS_DIR, 'acp-webview.js'), 'utf8');
  assert.match(
    acpWebviewJs,
    new RegExp(`this\\.extensionVersion\\s*=\\s*(?:\\(\\s*options\\s*&&\\s*options\\.extensionVersion\\s*\\)|options\\.extensionVersion)\\s*\\|\\|\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/acp-webview.js must default extensionVersion fallback to '${versionName}'`
  );

  const acpClientJs = fs.readFileSync(path.join(TOOLS_DIR, 'acp-client.js'), 'utf8');
  assert.match(
    acpClientJs,
    new RegExp(`this\\.clientVersion\\s*=\\s*(?:\\(\\s*options\\s*&&\\s*options\\.clientVersion\\s*\\)|options\\.clientVersion)\\s*\\|\\|\\s*['"]${escapedVersion}['"]`),
    `kucode-tools/acp-client.js must default clientVersion fallback to '${versionName}'`
  );
});
