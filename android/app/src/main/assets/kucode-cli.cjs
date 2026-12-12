#!/opt/openvscode-server/node
'use strict';
const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn} = require('node:child_process');

const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const MAX_DIAGNOSTICS_RESPONSE_BYTES = 32 * 1024 * 1024;

function parseTraceParent(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = TRACEPARENT_RE.exec(trimmed);
  if (!match) return null;
  const version = match[1].toLowerCase();
  const traceId = match[2].toLowerCase();
  const parentSpanId = match[3].toLowerCase();
  const traceFlags = match[4].toLowerCase();
  if (version === 'ff' || traceId === ZERO_TRACE_ID || parentSpanId === ZERO_SPAN_ID) {
    return null;
  }
  return {
    version,
    traceId,
    parentSpanId,
    traceFlags,
    normalized: `${version}-${traceId}-${parentSpanId}-${traceFlags}`,
  };
}

function newSpanId(avoidSpanId) {
  let id = ZERO_SPAN_ID;
  while (id === ZERO_SPAN_ID || (avoidSpanId && id === avoidSpanId)) {
    id = crypto.randomBytes(8).toString('hex');
  }
  return id;
}

function deriveChildTraceParent(raw) {
  const parsed = parseTraceParent(raw);
  if (!parsed) return null;
  const spanId = newSpanId(parsed.parentSpanId);
  return {
    traceId: parsed.traceId,
    parentSpanId: parsed.parentSpanId,
    spanId,
    traceFlags: parsed.traceFlags,
    parentTraceparent: parsed.normalized,
    traceparent: `00-${parsed.traceId}-${spanId}-${parsed.traceFlags}`,
  };
}

function statOrNull(targetPath) {
  try {
    return fs.statSync(targetPath);
  } catch (_) {
    return null;
  }
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (_) {
    return null;
  }
}

function isRegularFile(targetPath) {
  const st = statOrNull(targetPath);
  return Boolean(st && st.isFile());
}

function isDirectory(targetPath) {
  const st = statOrNull(targetPath);
  return Boolean(st && st.isDirectory());
}

function isExecutableFile(targetPath) {
  try {
    if (!isRegularFile(targetPath)) return false;
    fs.accessSync(targetPath, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function sanitizeDetailPath(value) {
  return String(value ?? '').replace(/\0/g, '\\0');
}

function validateConfinedDirectory(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.length === 0 || targetPath.includes('\0')) {
    return null;
  }
  if (!path.isAbsolute(targetPath)) {
    return null;
  }
  const normalized = targetPath.length > 1 ? (targetPath.replace(/\/+$/, '') || '/') : targetPath;
  const st = lstatOrNull(normalized);
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    return null;
  }
  return normalized;
}

function validateConfinedRegularFile(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.length === 0 || targetPath.includes('\0')) {
    return null;
  }
  if (!path.isAbsolute(targetPath) || targetPath.endsWith('/')) {
    return null;
  }
  const st = lstatOrNull(targetPath);
  if (!st || st.isSymbolicLink() || !st.isFile()) {
    return null;
  }
  return targetPath;
}

function isConfinedExecutableFile(targetPath) {
  const valid = validateConfinedRegularFile(targetPath);
  if (!valid) return false;
  try {
    fs.accessSync(valid, fs.constants.X_OK);
    return true;
  } catch (_) {
    return false;
  }
}

function readConfinedRegularFileUtf8(targetPath) {
  const valid = validateConfinedRegularFile(targetPath);
  if (!valid) return null;
  const nofollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  let fd = null;
  try {
    fd = fs.openSync(valid, fs.constants.O_RDONLY | nofollowFlag);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    return fs.readFileSync(fd, 'utf8');
  } catch (_) {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch (_) {}
    }
  }
}

function redactAdminToken(text) {
  const str = String(text ?? '');
  const tok = process.env.KUCODE_ADMIN_TOKEN;
  if (typeof tok === 'string' && tok.length > 0 && str.includes(tok)) {
    return str.split(tok).join('[REDACTED]');
  }
  return str;
}

function getAdminConfig() {
  const port = Number(process.env.KUCODE_ADMIN_PORT);
  const token = process.env.KUCODE_ADMIN_TOKEN;
  if (!Number.isInteger(port) || port <= 0 || port > 65535 || !token) {
    return null;
  }
  return {port, token};
}

const responseHttpStatus = new WeakMap();

function request(method, route, body, options = {}) {
  const admin = getAdminConfig();
  if (!admin) {
    return Promise.reject(new Error('KuCode host bridge unavailable'));
  }
  const timeoutMs = options && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : 10000;
  const payload = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
  const headers = {'X-KuCode-Token': admin.token, 'Content-Type': 'application/json', 'Content-Length': payload.length};
  const tp = parseTraceParent(process.env.TRACEPARENT);
  if (tp) headers.traceparent = tp.normalized;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: admin.port, method, path: route, timeout: timeoutMs,
      headers,
    }, res => {
      let length = 0;
      const chunks = [];
      res.on('data', chunk => {
        length += chunk.length;
        if (length > 65536) { res.destroy(new Error('Host response too large')); return; }
        chunks.push(chunk);
      });
      res.on('error', err => reject(new Error(redactAdminToken(err && err.message ? err.message : String(err)))));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let result;
        try {
          result = JSON.parse(raw);
        } catch (_) {
          reject(new Error('Host API HTTP ' + res.statusCode + ': ' + redactAdminToken(raw.trim().slice(0, 200))));
          return;
        }
        if (!result || typeof result !== 'object') {
          if (res.statusCode >= 400) {
            reject(new Error('Host API HTTP ' + res.statusCode + ': ' + redactAdminToken(raw.trim().slice(0, 200))));
            return;
          }
          reject(new Error('Unsupported Android host bridge version'));
          return;
        }
        if (result.version !== 1) {
          if (res.statusCode >= 400 && !('version' in result)) {
            const msg = typeof result.message === 'string' ? result.message : raw.trim().slice(0, 200);
            reject(new Error('Host API HTTP ' + res.statusCode + ': ' + redactAdminToken(msg)));
            return;
          }
          reject(new Error('Unsupported Android host bridge version'));
          return;
        }
        if (typeof result.message === 'string') {
          result.message = redactAdminToken(result.message);
        }
        responseHttpStatus.set(result, res.statusCode || 0);
        resolve(result);
      });
    });
    req.on('timeout', () => req.destroy(new Error('Host request timed out')));
    req.on('error', err => reject(new Error(redactAdminToken(err && err.message ? err.message : String(err)))));
    req.end(payload);
  });
}

function requestHostText(method, route, rawBody = '', timeoutMs = 15000) {
  const admin = getAdminConfig();
  if (!admin) {
    const unavailable = new Error('KuCode host bridge unavailable');
    unavailable.bridgeUnavailable = true;
    return Promise.reject(unavailable);
  }
  const payload = rawBody ? Buffer.from(rawBody, 'utf8') : Buffer.alloc(0);
  const headers = {'X-KuCode-Token': admin.token};
  if (method === 'POST') {
    headers['Content-Length'] = String(payload.length);
    if (payload.length > 0) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
    }
  }
  const tp = parseTraceParent(process.env.TRACEPARENT);
  if (tp) headers.traceparent = tp.normalized;
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: admin.port,
      method,
      path: route,
      timeout: timeoutMs,
      headers,
    }, res => {
      let length = 0;
      const chunks = [];
      res.on('data', chunk => {
        length += chunk.length;
        if (length > MAX_DIAGNOSTICS_RESPONSE_BYTES) {
          res.destroy(new Error('Host diagnostics response exceeds 32 MiB limit'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(body);
        } else {
          const httpErr = new Error('HTTP ' + res.statusCode + ': ' + redactAdminToken(body.trim().slice(0, 400)));
          httpErr.httpStatus = res.statusCode;
          reject(httpErr);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Host request timed out')));
    req.on('error', reject);
    req.end(method === 'POST' ? payload : undefined);
  });
}

function inspectTool(candidate) {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    if (!fs.statSync(candidate).isFile()) return null;
    const real = fs.realpathSync(candidate);
    const fd = fs.openSync(real, 'r');
    let abi = 'script-or-unknown';
    try {
      const header = Buffer.alloc(20);
      if (fs.readSync(fd, header, 0, 20, 0) === 20 && header.subarray(0, 4).equals(Buffer.from([0x7f, 69, 76, 70]))) {
        abi = header[4] === 2 && header[5] === 1 && header.readUInt16LE(18) === 183 ? 'aarch64' : 'non-aarch64-elf';
      }
    } finally { fs.closeSync(fd); }
    return {path: candidate, real, abi};
  } catch (_) { return null; }
}

function findTool(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const tool = inspectTool(path.join(dir, name));
    if (tool) return tool;
  }
  return null;
}

function androidBuildTools() {
  const sdk = process.env.ANDROID_HOME;
  if (!sdk || !path.isAbsolute(sdk)) return {};
  const dir = path.join(sdk, 'build-tools');
  try {
    return Object.fromEntries(fs.readdirSync(dir, {withFileTypes: true})
      .filter(entry => entry.isDirectory() && /^[0-9][0-9A-Za-z_.-]*$/.test(entry.name)).slice(0, 32)
      .map(entry => [entry.name, Object.fromEntries(['aapt2', 'zipalign', 'apksigner']
        .map(name => [name, inspectTool(path.join(dir, entry.name, name))]))]));
  } catch (_) { return {}; }
}

function androidPlatforms() {
  const sdk = process.env.ANDROID_HOME;
  if (!sdk || !path.isAbsolute(sdk)) return [];
  try {
    return fs.readdirSync(path.join(sdk, 'platforms'), {withFileTypes: true})
      .filter(entry => entry.isDirectory() && /^android-[0-9A-Za-z_.-]+$/.test(entry.name))
      .map(entry => entry.name)
      .sort()
      .slice(0, 32);
  } catch (_) { return []; }
}

function resolveJavaHome(tools = {}, env = process.env, options = {}) {
  if (typeof env?.JAVA_HOME === 'string' && env.JAVA_HOME.trim()) {
    return env.JAVA_HOME.trim();
  }
  for (const real of [tools?.javac?.real, tools?.java?.real]) {
    if (typeof real === 'string' && path.isAbsolute(real) && path.basename(path.dirname(real)) === 'bin') {
      const jdk = path.dirname(path.dirname(real));
      if (jdk && jdk !== '/') {
        try {
          if (fs.statSync(path.join(jdk, 'release')).isFile()) {
            return jdk;
          }
        } catch (_) {}
      }
    }
  }
  const defaultJavaHome = options?.defaultJavaHome || '/usr/lib/jvm/default-java';
  if (typeof defaultJavaHome === 'string' && defaultJavaHome) {
    try {
      const releaseOk = fs.statSync(path.join(defaultJavaHome, 'release')).isFile();
      const javaBin = path.join(defaultJavaHome, 'bin', 'java');
      if (releaseOk && fs.statSync(javaBin).isFile()) {
        fs.accessSync(javaBin, fs.constants.X_OK);
        return defaultJavaHome;
      }
    } catch (_) {}
  }
  return 'unknown';
}

const SDK_DOCTOR_TOOL_NAMES = [
  'java', 'javac', 'kotlinc', 'gradle', 'android', 'sdkmanager', 'mise',
  'node', 'npm', 'tsc', 'python3', 'uv', 'go', 'ruby', 'bundle', 'cargo',
  'gcc', 'g++', 'clang', 'cmake', 'git',
];

function collectSdkDoctor() {
  const tools = Object.fromEntries(SDK_DOCTOR_TOOL_NAMES.map(name => [name, findTool(name)]));
  const buildTools = androidBuildTools();
  const platforms = androidPlatforms();
  const result = {
    version: 1,
    architecture: process.arch,
    buildTools,
    platforms,
    home: process.env.HOME,
    androidHome: process.env.ANDROID_HOME,
    javaHome: resolveJavaHome(tools, process.env),
    tools,
  };
  const nonArm64 = [];
  for (const [name, info] of Object.entries(tools)) {
    if (info && info.abi === 'non-aarch64-elf') nonArm64.push(name);
  }
  for (const [ver, group] of Object.entries(buildTools)) {
    for (const [name, info] of Object.entries(group || {})) {
      if (info && info.abi === 'non-aarch64-elf') nonArm64.push(`build-tools/${ver}/${name}`);
    }
  }
  const ok = process.arch === 'arm64' && nonArm64.length === 0;
  return {result, exit: ok ? 0 : 1, nonArm64};
}

async function checkWatcher(watcher, workspace, timeoutMs = 6000) {
  const markerName = `.kucode-watch-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  const marker = path.join(workspace, markerName);
  const resolvedMarker = path.resolve(marker);
  let subscription;
  let timer;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.unlinkSync(marker);
    } catch (_) {}
  };
  process.once('exit', cleanup);
  try {
    let onEvent;
    const received = new Promise((resolve, reject) => {
      onEvent = (error, events) => {
        if (error) {
          reject(error);
        } else if (
          Array.isArray(events) &&
          events.some(e =>
            e &&
            e.type === 'create' &&
            (e.path === marker ||
              path.resolve(String(e.path || '')) === resolvedMarker ||
              path.basename(String(e.path || '')) === markerName)
          )
        ) {
          resolve();
        }
      };
    });
    received.catch(() => {});
    subscription = await watcher.subscribe(workspace, onEvent);
    fs.writeFileSync(marker, 'watch', {flag: 'wx', mode: 0o600});
    await Promise.race([
      received,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Watcher check timed out: no create event for the workspace file')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
    try {
      if (subscription && typeof subscription.unsubscribe === 'function') {
        await subscription.unsubscribe();
      }
    } finally {
      process.removeListener('exit', cleanup);
      cleanup();
    }
  }
}

async function checkPty(pty, timeoutMs = 6000) {
  const sentinel = `__kucode_pty_${crypto.randomBytes(8).toString('hex')}__`;
  const currentPath = String(process.env.PATH || '');
  const pathParts = currentPath ? currentPath.split(':') : [];
  for (const dir of ['/usr/bin', '/bin']) {
    if (!pathParts.includes(dir)) pathParts.push(dir);
  }
  const terminal = pty.spawn('/bin/sh', [], {
    cols: 80,
    rows: 24,
    env: {...process.env, PATH: pathParts.join(':')},
  });
  let timer;
  let retryTimer;
  let dataDisposable;
  let exitDisposable;
  let killed = false;
  let output = '';
  const cleanup = () => {
    if (killed) return;
    killed = true;
    try {
      terminal.kill();
    } catch (_) {}
  };
  process.once('exit', cleanup);
  try {
    await new Promise((resolve, reject) => {
      const probeCmd = `stty size; echo '${sentinel}'\n`;
      const sendProbe = () => {
        terminal.resize(100, 30);
        terminal.write(probeCmd);
      };
      const check = () => {
        const hasSize = /(?:^|[\r\n])\s*30\s+100\s*(?:[\r\n]|$)/.test(output);
        const hasSentinel = output.split(/\r?\n/).some(line => line.trim() === sentinel);
        if (hasSize && hasSentinel) resolve();
      };
      timer = setTimeout(
        () => reject(new Error('PTY check timed out: resized 30 100 size or sentinel acknowledgement missing')),
        timeoutMs,
      );
      dataDisposable = terminal.onData(chunk => {
        output = (output + String(chunk ?? '')).slice(-8192);
        check();
      });
      if (typeof terminal.onExit === 'function') {
        exitDisposable = terminal.onExit((info = {}) => {
          const exitCode = info.exitCode ?? 0;
          const signal = info.signal;
          if (exitCode !== 0 || signal) {
            reject(new Error('PTY exited: ' + exitCode + ', signal=' + signal));
          } else {
            check();
          }
        });
      }
      try {
        sendProbe();
        if (timeoutMs >= 2000) {
          retryTimer = setInterval(() => {
            if (killed) return;
            try {
              sendProbe();
            } catch (_) {}
          }, 1000);
        }
      } catch (err) {
        reject(err);
      }
    });
  } finally {
    clearTimeout(timer);
    clearInterval(retryTimer);
    if (dataDisposable && typeof dataDisposable.dispose === 'function') {
      try { dataDisposable.dispose(); } catch (_) {}
    }
    if (exitDisposable && typeof exitDisposable.dispose === 'function') {
      try { exitDisposable.dispose(); } catch (_) {}
    }
    process.removeListener('exit', cleanup);
    cleanup();
  }
}

// Use the existing Flight Recorder event route; never include command arguments or secrets.
async function postEventWithSource(source, level, message, traceparent) {
  const admin = getAdminConfig();
  if (!admin) return;
  const payload = Buffer.from(JSON.stringify({level, source, msg: redactAdminToken(message)}));
  const headers = {'X-KuCode-Token': admin.token, 'Content-Type': 'application/json', 'Content-Length': payload.length};
  const tp = parseTraceParent(traceparent || process.env.TRACEPARENT);
  if (tp) headers.traceparent = tp.normalized;
  await new Promise(resolve => {
    const req = http.request({host: '127.0.0.1', port: admin.port, path: '/event', method: 'POST', timeout: 1500,
      headers}, res => { res.resume(); res.on('end', resolve); });
    req.on('error', resolve);
    req.on('timeout', () => req.destroy(new Error('event timeout')));
    req.end(payload);
  });
}

async function event(level, message, traceparent) {
  await postEventWithSource('selfhost.build', level, message, traceparent);
}

// Post completed OTel span to Flight Recorder; never include command arguments or secrets.
async function postSpan(spanPayload, traceparent) {
  const admin = getAdminConfig();
  if (!admin) return;
  const payload = Buffer.from(JSON.stringify(spanPayload));
  const headers = {'X-KuCode-Token': admin.token, 'Content-Type': 'application/json', 'Content-Length': payload.length};
  const tp = parseTraceParent(traceparent || process.env.TRACEPARENT);
  if (tp) headers.traceparent = tp.normalized;
  await new Promise(resolve => {
    const req = http.request({host: '127.0.0.1', port: admin.port, path: '/span', method: 'POST', timeout: 1500,
      headers}, res => { res.resume(); res.on('end', resolve); });
    req.on('error', resolve);
    req.on('timeout', () => req.destroy(new Error('span timeout')));
    req.end(payload);
  });
}

function probeBindMountSentinel(dir) {
  const sentinel = path.join(
    dir,
    `.kucode-mount-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.tmp`,
  );
  const expected = `kucode-mount-${crypto.randomBytes(6).toString('hex')}`;
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      fs.unlinkSync(sentinel);
    } catch (_) {}
  };
  process.once('exit', cleanup);
  try {
    fs.writeFileSync(sentinel, expected, {encoding: 'utf8', flag: 'wx', mode: 0o600});
    const actual = fs.readFileSync(sentinel, 'utf8');
    if (actual !== expected) {
      throw new Error('sentinel read-back mismatch');
    }
    fs.unlinkSync(sentinel);
    cleaned = true;
  } finally {
    process.removeListener('exit', cleanup);
    cleanup();
  }
}

function readSystemCaBundle(options = {}) {
  const hasExplicitOverride = Boolean(options.caCertPath || process.env.SSL_CERT_FILE);
  const caPath = options.caCertPath || process.env.SSL_CERT_FILE || '/etc/ssl/certs/ca-certificates.crt';
  try {
    const pem = fs.readFileSync(caPath, 'utf8');
    const matches = pem.match(/-----BEGIN CERTIFICATE-----/g);
    const certCount = matches ? matches.length : 0;
    if (certCount === 0) {
      return {status: 'FAIL', caPath, pem: null, certCount: 0, detail: `no PEM certificates found in ${caPath}`};
    }
    return {status: 'PASS', caPath, pem, certCount, detail: `${certCount} certificate(s) loaded from ${caPath}`};
  } catch (err) {
    if (err && err.code === 'ENOENT' && !hasExplicitOverride && process.platform !== 'linux') {
      return {status: 'NOT RUN', caPath, pem: null, certCount: 0, detail: `${caPath} absent on ${process.platform} host`};
    }
    return {
      status: 'FAIL',
      caPath,
      pem: null,
      certCount: 0,
      detail: `${caPath}: ${redactAdminToken(err.message)}`,
    };
  }
}

function validateConfinedNetworkUrls(rawEnvUrls) {
  if (typeof rawEnvUrls !== 'string' || rawEnvUrls.includes('\0')) {
    return {ok: false, detail: 'invalid KUCODE_NETWORK_URLS: NUL byte rejected'};
  }
  const segments = rawEnvUrls.split(',').map(s => s.trim()).filter(Boolean);
  if (segments.length < 1 || segments.length > 8) {
    return {
      ok: false,
      detail: `invalid KUCODE_NETWORK_URLS: must contain 1..8 HTTPS URLs (got ${segments.length})`,
    };
  }
  const urls = [];
  for (const seg of segments) {
    let parsedUrl;
    try {
      parsedUrl = new URL(seg);
    } catch (_) {
      return {ok: false, detail: 'invalid KUCODE_NETWORK_URLS entry: malformed URL'};
    }
    const safeTarget = parsedUrl.origin && parsedUrl.origin !== 'null'
      ? `${parsedUrl.origin}${parsedUrl.pathname}`
      : `protocol ${parsedUrl.protocol || 'unknown'}`;
    if (parsedUrl.protocol !== 'https:') {
      return {
        ok: false,
        detail: `invalid KUCODE_NETWORK_URLS entry (${safeTarget}): only https: URLs are allowed`,
      };
    }
    if (!parsedUrl.hostname) {
      return {ok: false, detail: 'invalid KUCODE_NETWORK_URLS entry: missing hostname'};
    }
    if (parsedUrl.username || parsedUrl.password || parsedUrl.search || parsedUrl.hash) {
      return {
        ok: false,
        detail: `invalid KUCODE_NETWORK_URLS entry (${safeTarget}): userinfo, query, and hash are not allowed`,
      };
    }
    urls.push(`${parsedUrl.origin}${parsedUrl.pathname}`);
  }
  return {ok: true, urls};
}

function verifyHttpsWithSystemCa(targetUrl, systemCaPem, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'https:') {
      reject(new Error(`Unsupported non-HTTPS URL: ${parsed.protocol}`));
      return;
    }
    dns.promises.lookup(parsed.hostname).then(() => {
      const req = https.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: (parsed.pathname || '/') + (parsed.search || ''),
        method: 'GET',
        ca: [systemCaPem],
        rejectUnauthorized: true,
        agent: false,
        timeout: timeoutMs,
        headers: {
          'User-Agent': 'KuCode-Doctor/0.13.0',
          Connection: 'close',
        },
      }, res => {
        res.resume();
        res.on('error', err => reject(new Error(`${parsed.origin}: ${err.message}`)));
        res.on('end', () => {
          const rateLimitRemaining = String((res.headers && res.headers['x-ratelimit-remaining']) || '').trim();
          if (res.statusCode >= 200 && res.statusCode < 400) {
            resolve(`${parsed.origin} -> HTTP ${res.statusCode}`);
          } else if ((res.statusCode === 403 || res.statusCode === 429) && rateLimitRemaining === '0') {
            resolve(`${parsed.origin} -> HTTP ${res.statusCode} (TLS verified, rate-limited)`);
          } else {
            reject(new Error(`${parsed.origin} returned HTTP ${res.statusCode}`));
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error(`HTTPS request timed out for ${parsed.origin}`)));
      req.on('error', err => reject(new Error(`${parsed.origin}: ${err.message}`)));
      req.end();
    }).catch(err => reject(new Error(`DNS lookup failed for ${parsed.hostname}: ${err.message}`)));
  });
}

async function doctor(args = [], options = {}) {
  const sdkOnly = args.includes('--sdk-only');
  const runtimeOnly = args.includes('--runtime-only');
  const networkFlag = args.includes('--network');
  const probeTimeoutMs = options.probeTimeoutMs || 6000;
  const envVars = options && options.env && typeof options.env === 'object' ? options.env : process.env;

  const startMs = Date.now();
  const checks = [];
  let sdk = null;

  async function runCheck(id, name, fn) {
    const t0 = Date.now();
    try {
      const outcome = await fn();
      checks.push({
        id,
        name,
        status: outcome.status,
        durationMs: Math.max(0, Date.now() - t0),
        detail: redactAdminToken(outcome.detail || ''),
      });
    } catch (err) {
      checks.push({
        id,
        name,
        status: 'FAIL',
        durationMs: Math.max(0, Date.now() - t0),
        detail: redactAdminToken(err && err.message ? err.message : String(err)),
      });
    }
  }

  if (!runtimeOnly) {
    await runCheck('sdk-abi', 'SDK & Toolchain ELF ABI', async () => {
      const collected = collectSdkDoctor();
      sdk = collected.result;
      if (collected.exit === 0) {
        return {
          status: 'PASS',
          detail: `arch=${sdk.architecture}, javaHome=${sdk.javaHome}, platforms=${sdk.platforms.length}`,
        };
      }
      const reasons = [];
      if (sdk.architecture !== 'arm64') reasons.push(`architecture=${sdk.architecture} (expected arm64)`);
      if (collected.nonArm64.length > 0) reasons.push(`non-aarch64-elf: ${collected.nonArm64.join(', ')}`);
      return {status: 'FAIL', detail: reasons.join('; ') || 'ABI verification failed'};
    });
  }

  if (!sdkOnly) {
    await runCheck('runtime-binaries', 'Node & OpenVSCode Binaries', async () => {
      if (options.openvscodeBin) {
        if (isExecutableFile(options.openvscodeBin)) {
          return {status: 'PASS', detail: `node=${process.version}, openvscode=${options.openvscodeBin}`};
        }
        return {status: 'FAIL', detail: `openvscode binary missing or non-executable: ${options.openvscodeBin}`};
      }
      const envOvDir = envVars.KUCODE_OPENVSCODE_DIR;
      if (typeof envOvDir === 'string' && envOvDir.length > 0) {
        const validOvDir = validateConfinedDirectory(envOvDir);
        if (!validOvDir) {
          return {status: 'FAIL', detail: `invalid KUCODE_OPENVSCODE_DIR: ${sanitizeDetailPath(envOvDir)}`};
        }
        const candidateBin = path.join(validOvDir, 'bin', 'openvscode-server');
        if (isConfinedExecutableFile(candidateBin)) {
          return {status: 'PASS', detail: `node=${process.version}, openvscode=${candidateBin}`};
        }
        return {status: 'FAIL', detail: `${candidateBin} missing, symlinked, or non-executable`};
      }
      const guestRoot = '/opt/openvscode-server';
      const defaultBin = '/opt/openvscode-server/bin/openvscode-server';
      if (!lstatOrNull(guestRoot)) {
        return {status: 'NOT RUN', detail: `node=${process.version}; ${guestRoot} absent on host`};
      }
      if (isExecutableFile(defaultBin)) {
        return {status: 'PASS', detail: `node=${process.version}, openvscode=${defaultBin}`};
      }
      return {status: 'FAIL', detail: `${defaultBin} missing or non-executable`};
    });

    await runCheck('pty', 'POSIX PTY Round-Trip & Resize', async () => {
      let ptyMod = options.ptyModule || null;
      if (!ptyMod) {
        const envOvDir = envVars.KUCODE_OPENVSCODE_DIR;
        let ovDir = '/opt/openvscode-server';
        if (typeof envOvDir === 'string' && envOvDir.length > 0) {
          const validOvDir = validateConfinedDirectory(envOvDir);
          if (!validOvDir) {
            return {status: 'FAIL', detail: `invalid KUCODE_OPENVSCODE_DIR: ${sanitizeDetailPath(envOvDir)}`};
          }
          ovDir = validOvDir;
        }
        const modPath = path.join(ovDir, 'node_modules', 'node-pty');
        if (!lstatOrNull(modPath)) {
          return {status: 'NOT RUN', detail: 'node-pty module not present on this host'};
        }
        ptyMod = require(modPath);
      }
      await checkPty(ptyMod, probeTimeoutMs);
      return {status: 'PASS', detail: 'PTY resized to 100x30 and echoed sentinel'};
    });

    await runCheck('watcher', 'Workspace File Watcher', async () => {
      let targetWs = options.workspaceDir;
      if (!targetWs) {
        const envWsDir = envVars.KUCODE_WORKSPACE_DIR;
        if (typeof envWsDir === 'string' && envWsDir.length > 0) {
          const validWsDir = validateConfinedDirectory(envWsDir);
          if (!validWsDir) {
            return {status: 'FAIL', detail: `invalid KUCODE_WORKSPACE_DIR: ${sanitizeDetailPath(envWsDir)}`};
          }
          targetWs = validWsDir;
        } else {
          targetWs = isDirectory('/workspace') ? '/workspace' : process.cwd();
        }
      }
      let watcherMod = options.watcherModule || null;
      if (!watcherMod) {
        const envOvDir = envVars.KUCODE_OPENVSCODE_DIR;
        let ovDir = '/opt/openvscode-server';
        if (typeof envOvDir === 'string' && envOvDir.length > 0) {
          const validOvDir = validateConfinedDirectory(envOvDir);
          if (!validOvDir) {
            return {status: 'FAIL', detail: `invalid KUCODE_OPENVSCODE_DIR: ${sanitizeDetailPath(envOvDir)}`};
          }
          ovDir = validOvDir;
        }
        const modPath = path.join(ovDir, 'node_modules', '@parcel', 'watcher');
        if (!lstatOrNull(modPath)) {
          return {status: 'NOT RUN', detail: '@parcel/watcher module not present on this host'};
        }
        watcherMod = require(modPath);
      }
      await checkWatcher(watcherMod, targetWs, probeTimeoutMs);
      return {status: 'PASS', detail: `create event delivered in ${targetWs}`};
    });

    await runCheck('bind-mounts', 'Persistent Bind Mounts', async () => {
      const hasOptionsMounts = Array.isArray(options.mountDirs);
      const envMountRaw = envVars.KUCODE_MOUNT_DIRS;
      const hasEnvMounts = !hasOptionsMounts && typeof envMountRaw === 'string' && envMountRaw.length > 0;
      if (hasEnvMounts) {
        const segments = envMountRaw.split(path.delimiter).map(s => s.trim()).filter(Boolean);
        if (segments.length === 0 || segments.length > 16) {
          return {
            status: 'FAIL',
            detail: `KUCODE_MOUNT_DIRS must contain 1..16 mount directories (got ${segments.length})`,
          };
        }
        const verified = [];
        const failed = [];
        for (const seg of segments) {
          const validDir = validateConfinedDirectory(seg);
          if (!validDir) {
            failed.push(`${sanitizeDetailPath(seg)} (invalid, relative, symlink, or not a directory)`);
            continue;
          }
          try {
            probeBindMountSentinel(validDir);
            verified.push(validDir);
          } catch (err) {
            failed.push(`${validDir} (${err.message})`);
          }
        }
        if (failed.length > 0) {
          return {status: 'FAIL', detail: `mount probe failed: ${failed.join('; ')}`};
        }
        return {status: 'PASS', detail: `verified write/read/unlink in ${verified.join(', ')}`};
      }

      const hasExplicitMounts = hasOptionsMounts;
      const mountDirs = hasExplicitMounts
        ? options.mountDirs
        : [process.env.HOME || '/root', '/workspace', '/var/log/kucode'];
      const verified = [];
      const missingNonGuest = [];
      const failed = [];
      for (const dir of mountDirs) {
        const st = statOrNull(dir);
        if (!st) {
          if (!hasExplicitMounts && !lstatOrNull(dir)) {
            missingNonGuest.push(dir);
          } else {
            failed.push(`${dir} (not a directory)`);
          }
          continue;
        }
        if (!st.isDirectory()) {
          failed.push(`${dir} (not a directory)`);
          continue;
        }
        try {
          probeBindMountSentinel(dir);
          verified.push(dir);
        } catch (err) {
          failed.push(`${dir} (${err.message})`);
        }
      }
      if (failed.length > 0) {
        return {status: 'FAIL', detail: `mount probe failed: ${failed.join('; ')}`};
      }
      if (!hasExplicitMounts && missingNonGuest.length > 0) {
        return {
          status: 'NOT RUN',
          detail: `verified ${verified.length}/${mountDirs.length}; guest mounts absent on host: ${missingNonGuest.join(', ')}`,
        };
      }
      if (verified.length === 0) {
        return {status: 'NOT RUN', detail: 'no mount directories configured'};
      }
      return {status: 'PASS', detail: `verified write/read/unlink in ${verified.join(', ')}`};
    });

    await runCheck('system-ca', 'System CA Certificate Bundle', async () => {
      const caRes = readSystemCaBundle(options);
      return {status: caRes.status, detail: caRes.detail};
    });

    await runCheck('host-bridge', 'Android Loopback Host Bridge', async () => {
      if (!getAdminConfig()) {
        return {status: 'NOT RUN', detail: 'KUCODE_ADMIN_PORT/KUCODE_ADMIN_TOKEN not configured'};
      }
      const raw = await requestHostText('GET', '/host-status', '', 5000);
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (_) {
        return {status: 'FAIL', detail: 'GET /host-status returned invalid JSON'};
      }
      if (!parsed || typeof parsed !== 'object') {
        return {status: 'FAIL', detail: 'GET /host-status returned non-object payload'};
      }
      return {status: 'PASS', detail: `host state=${parsed.state || 'ok'}`};
    });
  }

  if (!sdkOnly || networkFlag) {
    await runCheck('network-ca', 'Live HTTPS & DNS System CA Verification', async () => {
      if (!networkFlag) {
        return {status: 'NOT RUN', detail: 'pass --network to run live HTTPS/DNS checks'};
      }
      let urls;
      if (Array.isArray(options.networkUrls) && options.networkUrls.length > 0) {
        urls = options.networkUrls;
      } else if (typeof envVars.KUCODE_NETWORK_URLS === 'string' && envVars.KUCODE_NETWORK_URLS.trim().length > 0) {
        const parsedEnvUrls = validateConfinedNetworkUrls(envVars.KUCODE_NETWORK_URLS);
        if (!parsedEnvUrls.ok) {
          return {status: 'FAIL', detail: parsedEnvUrls.detail};
        }
        urls = parsedEnvUrls.urls;
      } else {
        urls = ['https://deb.debian.org/', 'https://api.github.com/zen'];
      }
      const caRes = readSystemCaBundle(options);
      if (caRes.status !== 'PASS' || !caRes.pem) {
        return {status: 'FAIL', detail: `cannot verify HTTPS without valid system CA: ${caRes.detail}`};
      }
      const results = [];
      for (const targetUrl of urls) {
        results.push(await verifyHttpsWithSystemCa(targetUrl, caRes.pem, options.networkTimeoutMs || 8000));
      }
      return {status: 'PASS', detail: results.join(', ')};
    });
  }

  const passCount = checks.filter(c => c.status === 'PASS').length;
  const failCount = checks.filter(c => c.status === 'FAIL').length;
  const notRunCount = checks.filter(c => c.status === 'NOT RUN').length;
  const ok = failCount === 0;
  const endMs = Math.max(startMs, Date.now());

  if (getAdminConfig()) {
    const childCtx = deriveChildTraceParent(process.env.TRACEPARENT);
    await postEventWithSource(
      'kucode.doctor',
      ok ? 'INFO' : 'WARN',
      `doctor ok=${ok} pass=${passCount} fail=${failCount} notRun=${notRunCount}`,
      childCtx ? childCtx.traceparent : null,
    );
    const spanPayload = {
      name: 'kucode.doctor',
      kind: 'INTERNAL',
      startMs,
      endMs,
      status: ok ? 'OK' : 'ERROR',
      attributes: {
        'kucode.doctor.pass_count': passCount,
        'kucode.doctor.fail_count': failCount,
        'kucode.doctor.not_run_count': notRunCount,
      },
    };
    if (childCtx) {
      spanPayload.traceId = childCtx.traceId;
      spanPayload.spanId = childCtx.spanId;
      spanPayload.parentSpanId = childCtx.parentSpanId;
    }
    await postSpan(spanPayload, childCtx ? childCtx.parentTraceparent : null);
  }

  return {
    version: 1,
    ok,
    architecture: process.arch,
    timestampUtc: new Date(startMs).toISOString(),
    sdk,
    summary: {
      pass: passCount,
      fail: failCount,
      notRun: notRunCount,
    },
    checks,
  };
}

function renderDoctorMarkdown(report) {
  const lines = [
    '# KuCode Environment & Runtime Doctor',
    '',
    `- Status: **${report.ok ? 'OK' : 'FAIL'}** (PASS=${report.summary.pass}, FAIL=${report.summary.fail}, NOT RUN=${report.summary.notRun})`,
    `- Architecture: \`${report.architecture}\``,
    `- Timestamp (UTC): \`${report.timestampUtc}\``,
    '',
    '## Checks',
  ];
  for (const chk of report.checks || []) {
    lines.push(`- [${chk.status}] **${chk.id}** (${chk.name}, ${chk.durationMs}ms) — ${redactAdminToken(chk.detail)}`);
  }
  return lines.join('\n') + '\n';
}

async function runLogs(args = [], options = {}) {
  let format = 'ai';
  let jsonFlag = false;
  let granularity = 'summary-and-errors';
  const positional = [];
  for (const arg of args) {
    if (arg === '--raw' || arg === '--timeline') format = 'raw';
    else if (arg === '--json') {
      format = 'json';
      jsonFlag = true;
    } else if (arg === '--otlp') format = 'otlp';
    else if (arg === '--ai') format = 'ai';
    else if (arg === '--summary') granularity = 'summary-and-errors';
    else if (arg === '--full') granularity = 'full';
    else if (arg === '-h' || arg === '--help') {
      return [
        'Usage:',
        '  kucode logs [show] [latest|current|prev|prev-abnormal|<sessionId>] [--ai|--raw|--json|--otlp] [--summary|--full]',
        '  kucode logs list [--json]',
        '  kucode logs export [latest|current|prev|prev-abnormal|<sessionId>] [outputPath] [--ai|--raw|--json|--otlp] [--summary|--full]',
        '  kucode logs otlp-flush [latest|current|prev|<sessionId>]',
        '',
      ].join('\n');
    } else {
      positional.push(arg);
    }
  }

  const sub = positional[0] || 'show';
  if (sub === 'list') {
    const jsonText = await requestHostText('GET', '/sessions', '', 15000);
    if (jsonFlag) {
      return jsonText.endsWith('\n') ? jsonText : jsonText + '\n';
    }
    const parsed = JSON.parse(jsonText);
    const sessions = parsed.sessions || [];
    if (sessions.length === 0) {
      return '(no recorded sessions)\n';
    }
    const lines = sessions.map(s => {
      const tag = s.isCurrentSession ? '[CURRENT]' : '[' + s.status + ']';
      return (
        s.sessionId + '  ' + tag + '  ' + s.exitCategory +
        '  dur=' + s.durationHuman + '  err=' + s.errorCount + '  warn=' + s.warnCount +
        '  started=' + s.startedAtUtc + (s.exitSummary ? '  (' + s.exitSummary + ')' : '')
      );
    });
    return lines.join('\n') + '\n';
  }

  if (sub === 'otlp-flush') {
    const targetSelector = positional[1];
    const body = targetSelector ? JSON.stringify({selector: targetSelector}) : '{}';
    const resp = await requestHostText('POST', '/otlp/flush', body, 30000);
    return resp.endsWith('\n') ? resp : resp + '\n';
  }

  const isExplicitCmd = sub === 'show' || sub === 'export';
  const rawSelector = (isExplicitCmd ? positional[1] : positional[0]) || 'latest';
  const encodedSelector = encodeURIComponent(rawSelector);
  const query = format === 'otlp'
    ? '?format=otlp&granularity=' + encodeURIComponent(granularity)
    : '?format=' + encodeURIComponent(format);

  let content;
  try {
    content = await requestHostText('GET', '/sessions/' + encodedSelector + query, '', 15000);
  } catch (err) {
    if (!err.httpStatus && format === 'ai' && rawSelector === 'latest') {
      const envVars = options && options.env && typeof options.env === 'object' ? options.env : process.env;
      const envFallback = envVars.KUCODE_LOGS_FALLBACK_PATH;
      const fallbackPath =
        typeof options.offlineFallbackPath === 'string' && options.offlineFallbackPath.length > 0
          ? options.offlineFallbackPath
          : (typeof envFallback === 'string' && envFallback.length > 0
            ? envFallback
            : '/var/log/kucode/latest-ai-report.md');
      const fallbackText = readConfinedRegularFileUtf8(fallbackPath);
      if (fallbackText !== null) {
        content = redactAdminToken(fallbackText);
      } else {
        throw err;
      }
    } else {
      throw err;
    }
  }

  if (sub === 'export') {
    const safeSelector = String(rawSelector).replace(/[^A-Za-z0-9_.-]/g, '_').replace(/^\.+/, '_') || 'latest';
    const suffix = format === 'otlp'
      ? '-otlp.json'
      : format === 'json'
        ? '.json'
        : format === 'raw'
          ? '.log'
          : '.md';
    const baseCwd = options.cwd || process.cwd();
    const dest = positional[2]
      ? path.resolve(baseCwd, positional[2])
      : path.resolve(baseCwd, `kucode-session-${safeSelector}${suffix}`);
    fs.writeFileSync(dest, content, 'utf8');
    return dest + '\n';
  }

  return content.endsWith('\n') ? content : content + '\n';
}

async function build(args) {
  if (args[0] !== '--' || !args[1]) throw new Error('Usage: kucode build -- <command> [args...]');
  const label = path.basename(args[1]).replace(/[^a-zA-Z0-9_.-]/g, '_').slice(0, 64);
  const childCtx = deriveChildTraceParent(process.env.TRACEPARENT);
  const startMs = Date.now();
  const start = process.hrtime.bigint();
  await event('INFO', 'start tool=' + label, childCtx ? childCtx.parentTraceparent : null);
  const env = {...process.env};
  delete env.KUCODE_ADMIN_TOKEN;
  delete env.KUCODE_ADMIN_PORT;
  if (childCtx) {
    env.TRACEPARENT = childCtx.traceparent;
  } else {
    delete env.TRACEPARENT;
  }
  const result = await new Promise(resolve => {
    const child = spawn(args[1], args.slice(2), {stdio: 'inherit', env, shell: false});
    child.on('error', err => {
      console.error('kucode build: failed to start ' + args[1] + ': ' + err.message);
      resolve({code: 127, signal: null});
    });
    child.on('exit', (code, signal) => resolve({code: code ?? 1, signal}));
  });
  const elapsedMs = Number((process.hrtime.bigint() - start) / 1000000n);
  const endMs = Math.max(startMs, Date.now());
  await event(
    result.code === 0 ? 'INFO' : 'WARN',
    'end tool=' + label + ' exit=' + result.code + ' elapsedMs=' + elapsedMs + ' signal=' + (result.signal || 'none'),
    childCtx ? childCtx.parentTraceparent : null,
  );
  const spanPayload = {
    name: 'proot.command',
    kind: 'CLIENT',
    startMs,
    endMs,
    status: result.code === 0 ? 'OK' : 'ERROR',
    attributes: {
      'kucode.command.tool': label,
      'process.exit.code': result.code,
      'kucode.build.signal': result.signal || 'none',
    },
  };
  if (childCtx) {
    spanPayload.traceId = childCtx.traceId;
    spanPayload.spanId = childCtx.spanId;
    spanPayload.parentSpanId = childCtx.parentSpanId;
  }
  await postSpan(spanPayload, childCtx ? childCtx.parentTraceparent : null);
  return result.code;
}

function parseFileTransferArgs(mode, rawArgs = []) {
  if (!Array.isArray(rawArgs)) {
    throw new Error(`Invalid arguments for ${mode}`);
  }
  const positional = [];
  let displayName;
  let mimeType;
  let endOfOptions = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (typeof arg !== 'string') {
      throw new Error(`Invalid argument for ${mode}`);
    }
    if (!endOfOptions && arg === '--') {
      endOfOptions = true;
      continue;
    }
    if (!endOfOptions && (arg === '--name' || arg.startsWith('--name='))) {
      if (mode !== 'export') {
        throw new Error(`Unknown option for ${mode}: --name`);
      }
      let val;
      if (arg === '--name') {
        if (i + 1 >= rawArgs.length) {
          throw new Error('Missing value for --name');
        }
        val = rawArgs[++i];
      } else {
        val = arg.slice('--name='.length);
      }
      if (typeof val !== 'string' || val.trim().length === 0 || val.includes('\0')) {
        throw new Error('Invalid --name value: must be non-empty and contain no NUL bytes');
      }
      displayName = val;
      continue;
    }
    if (!endOfOptions && (arg === '--mime' || arg.startsWith('--mime='))) {
      let val;
      if (arg === '--mime') {
        if (i + 1 >= rawArgs.length) {
          throw new Error('Missing value for --mime');
        }
        val = rawArgs[++i];
      } else {
        val = arg.slice('--mime='.length);
      }
      if (typeof val !== 'string' || val.trim().length === 0 || val.includes('\0')) {
        throw new Error('Invalid --mime value: must be non-empty and contain no NUL bytes');
      }
      mimeType = val;
      continue;
    }
    if (!endOfOptions && arg.startsWith('-')) {
      throw new Error(`Unknown option for ${mode}: ${redactAdminToken(arg.split('=')[0])}`);
    }
    positional.push(arg);
  }

  if (positional.length === 0) {
    throw new Error('File path required');
  }
  if (positional.length > 1) {
    throw new Error(`Unexpected extra argument for ${mode}`);
  }
  const rawPath = positional[0];
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    throw new Error('File path must not be empty');
  }
  if (rawPath.includes('\0')) {
    throw new Error('File path must not contain NUL bytes');
  }
  const resolvedPath = path.resolve(rawPath);
  if (resolvedPath.includes('\0')) {
    throw new Error('File path must not contain NUL bytes');
  }
  return {path: resolvedPath, displayName, mimeType};
}

async function runFileTransfer(mode, restArgs) {
  const {path: resolvedPath, displayName, mimeType} = parseFileTransferArgs(mode, restArgs);
  const body = mode === 'export'
    ? {
      path: resolvedPath,
      ...(displayName ? {displayName} : {}),
      ...(mimeType ? {mimeType} : {}),
    }
    : {
      path: resolvedPath,
      ...(mimeType ? {mimeType} : {}),
    };
  const result = await request('POST', '/api/v1/android/' + mode, body, {timeoutMs: 120000});
  if (!result || result.version !== 1) {
    throw new Error('Unsupported Android host bridge version');
  }
  const expectedState = mode === 'export' ? 'exported' : 'shared';
  const httpStatus = responseHttpStatus.get(result) ?? 200;
  const ok = httpStatus >= 200 && httpStatus < 300 && result.state === expectedState;
  return {result, exit: ok ? 0 : 1};
}

async function main(args = []) {
  const safeArgs = Array.isArray(args) ? args : [];
  const [group, command, value, extra] = safeArgs;
  if (group === 'sdk' && command === 'doctor') {
    const {result, exit} = collectSdkDoctor();
    return {result, exit};
  }
  if (group === 'doctor') {
    const report = await doctor(safeArgs.slice(1));
    return {result: report, exit: report.ok ? 0 : 1};
  }
  if (group === 'logs') {
    const output = await runLogs(safeArgs.slice(1));
    return {result: output, exit: 0};
  }
  if (group === 'export' || group === 'share') {
    return runFileTransfer(group, safeArgs.slice(1));
  }
  if (group !== 'android') {
    throw new Error(
      'Usage: kucode doctor [flags] | kucode logs <list|show|export|otlp-flush> | kucode sdk doctor | ' +
      'kucode export <path> [--name <displayName>] [--mime <mimeType>] | kucode share <path> [--mime <mimeType>] | ' +
      'kucode android capabilities|install <apk> [package]|export <path> [--name <displayName>] [--mime <mimeType>]|share <path> [--mime <mimeType>]|launch <package>|operation-status <id>|cancel <id>',
    );
  }
  if (command === 'export' || command === 'share') {
    return runFileTransfer(command, safeArgs.slice(2));
  }
  const base = '/api/v1/android/';
  let result;
  switch (command) {
    case 'capabilities': result = await request('GET', base + 'capabilities'); break;
    case 'install':
      if (!value) throw new Error('APK path required');
      result = await request('POST', base + 'install', {path: path.resolve(value), ...(extra ? {packageName: extra} : {})});
      break;
    case 'operation-status':
      if (!value) throw new Error('Operation ID required');
      result = await request('GET', base + 'operations/' + encodeURIComponent(value)); break;
    case 'cancel':
      if (!value) throw new Error('Operation ID required');
      result = await request('POST', base + 'cancel', {operationId: value}); break;
    case 'launch':
      if (!value) throw new Error('Package name required');
      result = await request('POST', base + 'launch', {packageName: value}); break;
    default: throw new Error('Unknown android command');
  }
  if (command === 'cancel') {
    const cancelFailed = ['failed', 'interrupted'].includes(result.state);
    return {result, exit: cancelFailed ? 1 : 0};
  }
  const failed = ['failed', 'interrupted', 'timed_out', 'cancelled'].includes(result.state);
  const pending = ['staging', 'submitting', 'submitted', 'awaiting_user'].includes(result.state);
  return {result, exit: failed ? 1 : command === 'operation-status' && pending ? 10 : 0};
}

if (require.main === module) {
  const subcommand = process.argv[2];
  if (subcommand === 'build') {
    build(process.argv.slice(3))
      .then(code => { process.exitCode = code; })
      .catch(error => { console.error(redactAdminToken(error && error.message ? error.message : String(error))); process.exitCode = 1; });
  } else if (subcommand === 'doctor') {
    const docArgs = process.argv.slice(3);
    const asMarkdown = docArgs.includes('--markdown');
    doctor(docArgs)
      .then(report => {
        if (asMarkdown) {
          process.stdout.write(renderDoctorMarkdown(report));
        } else {
          console.log(JSON.stringify(report));
        }
        process.exitCode = report.ok ? 0 : 1;
      })
      .catch(error => {
        console.error('kucode doctor: ' + redactAdminToken(error && error.message ? error.message : String(error)));
        process.exitCode = 1;
      });
  } else if (subcommand === 'logs') {
    runLogs(process.argv.slice(3))
      .then(output => {
        if (typeof output === 'string' && output.length > 0) {
          process.stdout.write(output.endsWith('\n') ? output : output + '\n');
        }
      })
      .catch(error => {
        console.error('kucode logs: ' + redactAdminToken(error && error.message ? error.message : String(error)));
        process.exitCode = 1;
      });
  } else {
    main(process.argv.slice(2)).then(({result, exit}) => {
      console.log(JSON.stringify(result));
      process.exitCode = exit;
    }).catch(error => {
      console.log(JSON.stringify({version: 1, state: 'failed', message: redactAdminToken(error && error.message ? error.message : String(error))}));
      process.exitCode = 1;
    });
  }
}

module.exports = {
  findTool,
  resolveJavaHome,
  main,
  build,
  parseTraceParent,
  deriveChildTraceParent,
  checkWatcher,
  checkPty,
  doctor,
  renderDoctorMarkdown,
  runLogs,
  validateConfinedDirectory,
  validateConfinedRegularFile,
  request,
  redactAdminToken,
};
